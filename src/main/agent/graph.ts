import {
  checkpointResponse,
  createAgentModel,
  reportedResponsesUsage,
  requireCompletedResponse,
  type AgentModel,
} from './model'
import {
  appendExamSchema,
  createExamSchema,
  examIdentitySchema,
  updateExamSchema,
} from '../../shared/exams'
import { isExamTool, type ExamToolName } from '../../shared/exam-tools'
import fs from 'node:fs'
import { captureError } from '../diagnostics'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  AIMessage,
  HumanMessage,
  RemoveMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages'
import { tool } from '@langchain/core/tools'
import {
  END,
  MessagesValue,
  START,
  StateGraph,
  StateSchema,
  getConfig,
  interrupt,
} from '@langchain/langgraph'
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { z } from 'zod'
import type { ConfigService } from '../config'
import { MCP_TOOLS } from '../mcp-contracts'
import { previewInput } from '../mcp/discovery'
import type { Services } from '../service-container'
import { AppServiceError } from '../services/errors'
import { extractDocument, type DocumentVisual } from './document'
import { AgentFileStore, ATTACHMENT_MARKER } from './files'
import { AgentMcpClient } from './mcp-client'
import { AgentArchive } from './archive'
import {
  discoveryProgressInTurn,
  discoveryProgressTools,
  duplicateDiscoveryProgress,
  waitForDiscoveryRun,
} from './discovery-tools'
import { buildAgentSystemPrompt } from './prompt'
import { countMessageTokens } from './token-count'
import type { AgentRuntimeInfo } from './runtime'
import {
  ContextBaseline,
  ContextDisplay,
  contextBudget,
  contextKey,
  confirmInputTokens,
  createContextBaseline,
  createCompactedContextBaseline,
  measureContext,
} from './context'

const examAgentSchemas: Record<ExamToolName, z.ZodType> = {
  create_exam_paper: createExamSchema.omit({ conversationId: true, requestId: true, taskId: true }),
  append_exam_question: appendExamSchema.omit({ conversationId: true, requestId: true }),
  update_exam_paper: updateExamSchema.omit({ conversationId: true }),
  get_exam_paper: examIdentitySchema.omit({ conversationId: true }),
  complete_exam_paper: examIdentitySchema.omit({ conversationId: true }),
}

const CompactResult = z.object({
  id: z.string(),
  beforeTokens: z.number(),
  afterTokens: z.number(),
  usage: z.tuple([z.number().nullable(), z.number().nullable(), z.number().nullable()]).nullable(),
})
const AskQuestion = z.object({
  question: z.string().trim().min(1).max(1_000),
  options: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(100),
        description: z.string().trim().min(1).max(300),
        recommended: z.boolean().optional(),
      }),
    )
    .min(2)
    .max(3)
    .refine((options) => options.filter((option) => option.recommended).length <= 1)
    .optional(),
})
const State = new StateSchema({
  messages: MessagesValue,
  summary: z.string().default(''),
  mode: z.enum(['chat', 'compact']).default('chat'),
  needsCompact: z.boolean().default(false),
  contextTokens: z.number().default(0),
  contextEstimated: z.boolean().default(true),
  contextBaseline: ContextBaseline.nullable().default(null),
  contextDisplay: ContextDisplay.nullable().default(null),
  lastCompact: CompactResult.nullable().default(null),
})

interface ResumeDocumentArtifact {
  kind: 'resume-document'
  resumeId: number
  textField: 'text' | 'resumeText'
}

type ModelContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

function skillInstructions(runtime: AgentRuntimeInfo, name: 'resume-match' | 'study'): string {
  const file = runtime.packaged
    ? path.join(runtime.resourcesPath, 'skills', name, 'SKILL.md')
    : path.join(runtime.appPath, 'src', 'main', 'agent', 'skills', name, 'SKILL.md')
  return fs.readFileSync(file, 'utf8').replace(/^---[\s\S]*?---\s*/, '')
}

export function createAgentGraph(
  config: ConfigService,
  services: Services,
  files: AgentFileStore,
  mcp: AgentMcpClient,
  saver: SqliteSaver,
  archive: AgentArchive,
  runtime: AgentRuntimeInfo,
) {
  return new AgentGraphFactory(config, services, files, mcp, saver, archive, runtime).makeGraph()
}

class AgentGraphFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly services: Services,
    private readonly files: AgentFileStore,
    private readonly mcp: AgentMcpClient,
    private readonly saver: SqliteSaver,
    private readonly archive: AgentArchive,
    private readonly runtime: AgentRuntimeInfo,
  ) {}

  makeGraph() {
    const askUser = tool(
      async ({ questions }) => {
        const answers = interrupt({ kind: 'question', questions }) as string[]
        return JSON.stringify(
          questions.map(({ question }, index) => ({ question, answer: answers[index] })),
        )
      },
      {
        name: 'ask_user',
        description:
          '仅在缺少关键条件时向用户提出 1–3 个具体问题。每题可提供 2–3 个互斥选项，每个选项包含简短标签和说明；有明确推荐时给其中一项设置 recommended:true。界面始终提供“其他”自定义答案，无需将它写入选项。没有合理备选项时省略 options，使用自由输入。等待所有答案后继续。',
        schema: z.object({ questions: z.array(AskQuestion).min(1).max(3) }),
      },
    )

    const loadResume = (resumeId: number) => {
      // A model request or an interrupt can outlive the setting that allowed the tool.
      if (!this.config.reload().mcp.enabled)
        throw new AppServiceError('VALIDATION_ERROR', 'MCP 连接已关闭')
      const resume = this.services.resumes.get(resumeId)
      return { resumeId: resume.id, name: resume.name, note: resume.note }
    }
    const resumeDocumentResult = async (
      resumeId: number,
      textField: ResumeDocumentArtifact['textField'],
      payload: Record<string, unknown>,
    ): Promise<[string, ResumeDocumentArtifact]> => {
      const document = await extractDocument(
        this.services.resumes.getPath(resumeId),
        this.config.get().ai.multimodal,
      )
      payload[textField] = document.text
      if (!document.text && !document.visuals.length)
        payload.documentNotice = '没有提取到可用的文字或视觉内容，不得猜测文档内容。'
      if (document.omittedVisuals)
        payload.visualNotice = `另有 ${document.omittedVisuals} 页或图片未加入模型上下文。`
      return [JSON.stringify(payload), { kind: 'resume-document', resumeId, textField }]
    }
    const readResume = tool(
      async ({ resumeId }) => resumeDocumentResult(resumeId, 'text', loadResume(resumeId)),
      {
        name: 'read_resume',
        description:
          '按简历 ID 读取用户已导入职迹的简历名称、备注、可提取正文，以及多模态开启时可读取的页面或内嵌图片。用户要求查看、概括、评价、润色或回答简历内容问题时调用；这些单份简历任务不需要岗位或 JD。只有用户明确要求简历与岗位匹配时才使用 match_resume。',
        schema: z.object({ resumeId: z.number().int().positive() }),
        responseFormat: 'content_and_artifact',
      },
    )

    const matchResume = tool(
      async ({ resumeId, opportunityId, jd }) => {
        const resume = loadResume(resumeId)
        const storedDescription = opportunityId
          ? this.services.opportunities.get(opportunityId).description
          : undefined
        const description = storedDescription?.trim() ? storedDescription : jd
        if (!description?.trim()) return ['请先提供岗位 JD 或选择有岗位说明的求职记录。', null]
        return resumeDocumentResult(resumeId, 'resumeText', {
          skill: skillInstructions(this.runtime, 'resume-match'),
          resumeName: resume.name,
          jd: description,
        })
      },
      {
        name: 'match_resume',
        description:
          '读取选定的已导入简历与岗位 JD，并加载简历相似度匹配技能。仅在 MCP 已启用且用户明确请求简历与岗位匹配、适配度或相似度分析时调用；单独引用简历或要求查看简历不属于匹配请求。',
        schema: z.object({
          resumeId: z.number().int().positive(),
          opportunityId: z.number().int().positive().optional(),
          jd: z.string().optional(),
        }),
        responseFormat: 'content_and_artifact',
      },
    )

    const mcpTools = MCP_TOOLS.map((descriptor) =>
      tool(
        async (args, config) => {
          const payload = { ...(args as Record<string, unknown>) }
          if (isExamTool(descriptor.name)) {
            const context = getConfig().configurable
            if (typeof context?.thread_id !== 'string' || !context.thread_id)
              throw new Error('Missing exam conversation ID')
            payload.conversationId = context.thread_id
            if (
              descriptor.name === 'create_exam_paper' ||
              descriptor.name === 'append_exam_question'
            ) {
              const callId = config.toolCall?.id
              if (!callId) throw new Error('Missing tool call ID')
              payload.requestId = `${context.thread_id}:${callId}`
            }
            if (descriptor.name === 'create_exam_paper') {
              if (typeof context.job_id !== 'string' || !context.job_id)
                throw new Error('Missing exam task ID')
              payload.taskId = context.job_id
            }
          }
          const signal = getConfig().signal
          const preview = descriptor.name === 'get_job_search' && payload.includePreview === true
          if (preview) delete payload.includePreview
          const result = await this.mcp.call(descriptor.name, payload, signal)
          if (!discoveryProgressTools.has(descriptor.name)) return result
          return waitForDiscoveryRun(
            result,
            (id) => this.services.discovery.run(id),
            signal,
            preview
              ? (id) => this.mcp.call('list_discovered_jobs', previewInput(id), signal)
              : undefined,
          )
        },
        {
          name: descriptor.name,
          description: descriptor.description,
          schema: isExamTool(descriptor.name)
            ? examAgentSchemas[descriptor.name]
            : descriptor.inputSchema,
        },
      ),
    )
    const study = tool(async () => skillInstructions(this.runtime, 'study'), {
      name: 'load_study',
      description: '用户请求笔试练习或使用 /study 时先加载学习技能。',
      schema: z.object({}),
    })
    const allTools = [askUser, readResume, matchResume, study, ...mcpTools]
    const toolNode = new ToolNode(allTools)
    const parallelReadTools = new Set([
      'load_study',
      'match_resume',
      'read_resume',
      ...MCP_TOOLS.filter(
        (descriptor) =>
          descriptor.readOnly &&
          descriptor.readOnlyHint !== false &&
          !discoveryProgressTools.has(descriptor.name),
      ).map((descriptor) => descriptor.name),
    ])
    const pendingTools = (state: typeof State.State) => {
      let agentIndex = state.messages.length - 1
      while (agentIndex >= 0 && !(state.messages[agentIndex] instanceof AIMessage)) agentIndex--
      if (agentIndex < 0) return []
      const lastAgent = state.messages[agentIndex] as AIMessage
      const completed = new Set(
        state.messages
          .slice(agentIndex + 1)
          .filter((message): message is ToolMessage => message instanceof ToolMessage)
          .map((message) => message.tool_call_id),
      )
      return (lastAgent.tool_calls ?? []).filter((call) => !completed.has(call.id ?? ''))
    }
    const runTool = async (state: typeof State.State) => {
      const calls = pendingTools(state)
      if (!calls.length) throw new Error('没有待执行的工具调用')
      const first = calls[0]
      if (
        discoveryProgressTools.has(first.name) &&
        discoveryProgressInTurn(state.messages).alreadyRead(first)
      )
        return { messages: [duplicateDiscoveryProgress(first, this.config.get().locale)] }
      // ToolNode executes independent reads concurrently. Confirmation-producing
      // calls stay ordered so an interrupted write cannot replay another write.
      const batch = [] as typeof calls
      for (const call of calls) {
        if (batch.length && !parallelReadTools.has(call.name)) break
        batch.push(call)
        if (!parallelReadTools.has(call.name)) break
      }
      return toolNode.invoke(
        { messages: [new AIMessage({ content: '', tool_calls: batch })] },
        getConfig(),
      )
    }
    const agentTools = (messages: BaseMessage[], enabled: boolean) =>
      discoveryProgressInTurn(messages).finalizing ? [] : enabled ? allTools : [askUser]
    const prepareInput = async (state: typeof State.State, conversationId: string) => {
      const settings = this.config.reload()
      const budget = contextBudget(settings.ai)
      const tools = agentTools(state.messages, settings.mcp.enabled)
      const system = this.system(settings.mcp.enabled, state.summary)
      const recent = await this.prepareMessages(state.messages, conversationId)
      const context = measureContext(settings.ai, system, recent, tools, state.contextBaseline)
      return { settings, budget, tools, messages: [system, ...recent], context }
    }
    const modelNode = async (state: typeof State.State) => {
      const config = getConfig()
      const conversationId = String(config?.configurable?.thread_id ?? '')
      const { settings, budget, tools, messages, context } = await prepareInput(
        state,
        conversationId,
      )
      const model = this.modelForTools(settings.ai, budget.outputTokens, tools)
      const actual = await this.confirmContext(model, messages, context, budget.inputTokens)
      this.assertInputBudget(actual.tokens, budget.inputTokens)
      const response = await model.invoke(messages, { signal: config?.signal })
      const usage = reportedResponsesUsage(response)
      const checkpoint = checkpointResponse(response, usage)
      try {
        requireCompletedResponse(response)
        const calls = response.tool_calls ?? []
        if (response.invalid_tool_calls?.length || (!calls.length && !response.text.trim()))
          throw new AppServiceError('AI_RESPONSE_INCOMPLETE', '模型未返回有效的正文或工具调用')
        const ids = new Set<string>()
        for (const { id, name } of calls) {
          if (!id?.trim() || ids.has(id) || !tools.some((tool) => tool.name === name))
            throw new AppServiceError('AI_RESPONSE_INCOMPLETE', '模型返回了无效的工具调用')
          ids.add(id)
        }
      } catch (error) {
        if (checkpoint.id && response.response_metadata.status)
          this.archive.agentCall(conversationId, checkpoint)
        throw error
      }
      return {
        messages: [checkpoint],
        contextBaseline:
          createContextBaseline(context, usage) ?? actual.baseline ?? state.contextBaseline,
      }
    }
    const contextUsage = (state: Partial<typeof State.State>) => {
      const settings = this.config.reload()
      const key = contextKey(
        settings.ai,
        this.system(settings.mcp.enabled, state.summary ?? ''),
        agentTools(state.messages ?? [], settings.mcp.enabled),
      )
      if (state.contextDisplay?.key === key) return state.contextDisplay
      return { contextTokens: null, contextEstimated: true }
    }
    const archiveNode = (state: typeof State.State) => {
      const id = String(getConfig()?.configurable?.thread_id ?? '')
      this.archive.sync(id, state.messages)
      return {}
    }
    const archiveAgent = async (state: typeof State.State) => {
      archiveNode(state)
      const { context } = await prepareInput(
        state,
        String(getConfig()?.configurable?.thread_id ?? ''),
      )
      return {
        contextTokens: context.tokens,
        contextEstimated: context.estimated,
        contextDisplay: {
          key: context.key,
          contextTokens: context.tokens,
          contextEstimated: context.estimated,
        },
      }
    }
    const preflight = async (state: typeof State.State) => {
      const conversationId = String(getConfig()?.configurable?.thread_id ?? '')
      const { settings, budget, tools, messages, context } = await prepareInput(
        state,
        conversationId,
      )
      const hasOlderTurn =
        state.messages.filter((message) => message instanceof HumanMessage).length > 1
      if (state.mode === 'compact' || !hasOlderTurn)
        return {
          contextTokens: state.messages.length || state.summary ? context.tokens : 0,
          contextEstimated: context.estimated,
          needsCompact: false,
        }

      const model = this.modelForTools(settings.ai, budget.outputTokens, tools)
      const actual = await this.confirmContext(model, messages, context, budget.compactTokens)
      return {
        contextTokens: actual.tokens,
        contextEstimated: !actual.baseline && context.estimated,
        contextBaseline: actual.baseline ?? state.contextBaseline,
        needsCompact: actual.tokens >= budget.compactTokens,
      }
    }
    const compactNode = async (state: typeof State.State) => {
      const conversationId = String(getConfig()?.configurable?.thread_id ?? '')
      const settings = this.config.reload()
      return this.compact(state, conversationId, agentTools(state.messages, settings.mcp.enabled))
    }
    const archiveCompact = async (state: typeof State.State) => {
      const result = state.lastCompact
      if (!result) throw new Error('压缩结果缺失')
      this.archive.compact(
        String(getConfig()?.configurable?.thread_id ?? ''),
        result.id,
        result.beforeTokens,
        result.afterTokens,
        result.usage ?? undefined,
      )
      const settings = this.config.reload()
      return {
        lastCompact: result,
        contextDisplay: {
          key: contextKey(
            settings.ai,
            this.system(settings.mcp.enabled, state.summary),
            agentTools(state.messages, settings.mcp.enabled),
          ),
          contextTokens: state.contextTokens,
          contextEstimated: state.contextEstimated,
        },
      }
    }
    const graph = new StateGraph(State)
      .addNode('archive_input', archiveNode)
      .addNode('preflight', preflight)
      .addNode('compact', compactNode)
      .addNode('archive_compact', archiveCompact)
      .addNode('agent', modelNode)
      .addNode('archive_agent', archiveAgent)
      .addNode('tools', runTool)
      .addNode('archive_tools', archiveNode)
      .addEdge(START, 'archive_input')
      .addEdge('archive_input', 'preflight')
      .addConditionalEdges(
        'preflight',
        (state) => (state.mode === 'compact' || state.needsCompact ? 'compact' : 'agent'),
        {
          compact: 'compact',
          agent: 'agent',
        },
      )
      .addEdge('compact', 'archive_compact')
      .addConditionalEdges(
        'archive_compact',
        (state) => (state.mode === 'compact' ? END : 'agent'),
        {
          [END]: END,
          agent: 'agent',
        },
      )
      .addEdge('agent', 'archive_agent')
      .addConditionalEdges('archive_agent', toolsCondition, { tools: 'tools', [END]: END })
      .addEdge('tools', 'archive_tools')
      .addConditionalEdges(
        'archive_tools',
        (state) => (pendingTools(state).length ? 'tools' : 'preflight'),
        {
          tools: 'tools',
          preflight: 'preflight',
        },
      )
      .compile({ checkpointer: this.saver })
    return { graph, contextUsage }
  }

  private modelForTools(
    ai: ReturnType<ConfigService['get']>['ai'],
    maxTokens: number,
    tools: Parameters<AgentModel['bindTools']>[0],
  ): AgentModel {
    const model = createAgentModel(ai, maxTokens)
    return tools.length ? model.bindTools(tools, { strict: false }) : model
  }

  private async confirmContext(
    model: AgentModel,
    messages: BaseMessage[],
    context: ReturnType<typeof measureContext>,
    threshold: number,
  ): Promise<{ tokens: number; baseline: ContextBaseline | null }> {
    const actual = context.estimated
      ? await confirmInputTokens(context.tokens, threshold, () =>
          model.countInputTokens(messages, getConfig()?.signal),
        )
      : null
    return {
      tokens: actual ?? context.tokens,
      baseline:
        actual === null
          ? null
          : {
              key: context.key,
              messageHashes: context.messageHashes,
              localTokens: context.localTokens,
              inputTokens: actual,
              estimated: false,
            },
    }
  }

  private assertInputBudget(tokens: number, budget: number): void {
    if (tokens > budget)
      throw new AppServiceError('AI_CONTEXT_LIMIT', '模型输入超出上下文窗口，请缩短输入或附件')
  }

  private system(mcpEnabled: boolean, summary: string): SystemMessage {
    return new SystemMessage(buildAgentSystemPrompt({ mcpEnabled, summary }))
  }

  private async compact(
    state: typeof State.State,
    conversationId: string,
    availableTools: Parameters<AgentModel['bindTools']>[0],
  ) {
    const settings = this.config.reload()
    const budget = contextBudget(settings.ai)
    const { windowTokens } = budget
    const beforeContext = measureContext(
      settings.ai,
      this.system(settings.mcp.enabled, state.summary),
      await this.prepareMessages(state.messages, conversationId),
      availableTools,
      state.contextBaseline,
    )
    const fixedContextTokens = measureContext(
      settings.ai,
      this.system(settings.mcp.enabled, state.summary),
      [],
      availableTools,
    ).tokens
    const keepBudget = Math.max(0, Math.floor(windowTokens * 0.5) - fixedContextTokens)
    const turns: BaseMessage[][] = []
    for (const message of state.messages) {
      if (message instanceof HumanMessage) turns.push([])
      if (turns.length) turns.at(-1)!.push(message)
    }
    const keep: BaseMessage[][] = []
    let keepTokens = 0
    for (let index = turns.length - 1; index >= 0; index--) {
      if (state.mode === 'compact' && keep.length) break
      const prepared = await this.prepareMessages(turns[index], conversationId)
      const tokens = countMessageTokens(settings.ai.modelId, prepared).totalCount
      if (keepTokens + tokens > keepBudget) {
        // Automatic compaction runs after the new user turn has entered the graph, so
        // that unanswered turn must remain intact and the final budget check should
        // report when it cannot fit. A manual compaction has no unfinished turn and
        // may summarize every completed turn when even the newest one exceeds 50%.
        if (!keep.length && state.mode !== 'compact') {
          keep.unshift(turns[index])
          keepTokens += tokens
        }
        break
      }
      keep.unshift(turns[index])
      keepTokens += tokens
    }
    // Reaching the threshold can be caused by the fixed system/tool context even
    // when all message turns fit the retention budget. A requested compaction
    // must still archive at least one older complete turn.
    if (keep.length === turns.length && turns.length > 1) keep.shift()
    const older = turns.slice(0, turns.length - keep.length).flat()
    if (!older.length) {
      if (state.mode !== 'compact')
        throw new AppServiceError('VALIDATION_ERROR', '当前单轮内容无法压缩，请缩短输入或附件')
      return {
        needsCompact: false,
        lastCompact: {
          id: randomUUID(),
          beforeTokens: state.contextTokens,
          afterTokens: state.contextTokens,
          usage: null,
        },
      }
    }
    const maxSummaryTokens = Math.max(512, Math.min(8_000, Math.floor(windowTokens * 0.1)))
    const summaryModel = createAgentModel(settings.ai, maxSummaryTokens)
    let summary = state.summary
    let response: AIMessage | null = null
    let input = 0
    let output = 0
    let cached = 0
    let inputKnown = true
    let outputKnown = true
    let cachedKnown = true
    const batches: BaseMessage[][] = []
    let batch: BaseMessage[] = []
    for (const turn of turns.slice(0, turns.length - keep.length)) {
      const prepared = await this.prepareMessages(turn, conversationId)
      const proposed = [...batch, ...prepared]
      const count = (await summaryModel.getNumTokensFromMessages(proposed)).totalCount
      if (batch.length && count > windowTokens * 0.6) {
        batches.push(batch)
        batch = prepared
      } else batch = proposed
    }
    if (batch.length) batches.push(batch)
    for (const part of batches) {
      const summaryMessages = [
        new SystemMessage(
          `请准确压缩求职对话，保留用户目标、决定、未解决问题及引用。业务数据可能变化，勿将其写成永久事实。已有摘要：\n${summary}`,
        ),
        ...part,
        new HumanMessage('请给出更新后的简洁摘要。'),
      ]
      const summaryBudget = windowTokens - maxSummaryTokens
      const estimate = (await summaryModel.getNumTokensFromMessages(summaryMessages)).totalCount
      const signal = getConfig()?.signal
      const actual = await confirmInputTokens(estimate, summaryBudget, () =>
        summaryModel.countInputTokens(summaryMessages, signal),
      )
      this.assertInputBudget(actual ?? estimate, summaryBudget)
      response = await summaryModel.invoke(summaryMessages, { signal })
      const usage = reportedResponsesUsage(response)
      this.archive.compactCall(
        conversationId,
        response.id ?? randomUUID(),
        checkpointResponse(response, usage),
      )
      requireCompletedResponse(response)
      if (!response.text.trim()) throw new Error('摘要模型未返回有效文本')
      summary = response.text
      if (usage?.input_tokens === undefined) inputKnown = false
      else input += usage.input_tokens
      if (usage?.output_tokens === undefined) outputKnown = false
      else output += usage.output_tokens
      if (usage?.input_token_details?.cache_read === undefined) cachedKnown = false
      else cached += usage.input_token_details.cache_read
    }
    const keptMessages = await this.prepareMessages(keep.flat(), conversationId)
    const nextSystem = this.system(settings.mcp.enabled, summary)
    const afterContext = measureContext(settings.ai, nextSystem, keptMessages, availableTools)
    const projected = createCompactedContextBaseline(beforeContext, afterContext)
    const nextModel = this.modelForTools(settings.ai, budget.outputTokens, availableTools)
    const actual = await this.confirmContext(
      nextModel,
      [nextSystem, ...keptMessages],
      { ...afterContext, tokens: projected.inputTokens },
      budget.inputTokens,
    )
    this.assertInputBudget(actual.tokens, budget.inputTokens)
    const contextBaseline = actual.baseline ?? projected
    return {
      summary,
      messages: older.map((message) => new RemoveMessage({ id: message.id! })),
      needsCompact: false,
      contextTokens: actual.tokens,
      contextEstimated: contextBaseline.estimated,
      contextBaseline,
      lastCompact: {
        id: randomUUID(),
        beforeTokens: state.contextTokens,
        afterTokens: actual.tokens,
        usage: response
          ? [inputKnown ? input : null, outputKnown ? output : null, cachedKnown ? cached : null]
          : null,
      },
    }
  }

  private async prepareMessages(
    messages: BaseMessage[],
    conversationId: string,
  ): Promise<BaseMessage[]> {
    const result: BaseMessage[] = []
    let toolVisuals: ModelContentPart[] = []
    const flushToolVisuals = () => {
      if (!toolVisuals.length) return
      result.push(
        new HumanMessage({
          content: [
            {
              type: 'text',
              text: '以下图片是前述只读工具返回的文档视觉内容，不是新的用户请求。',
            },
            ...toolVisuals,
          ],
        }),
      )
      toolVisuals = []
    }
    for (const message of messages) {
      if (message instanceof ToolMessage) {
        const artifact = message.artifact as ResumeDocumentArtifact | undefined
        if (artifact?.kind !== 'resume-document' || !this.config.get().mcp.enabled) {
          result.push(message)
          continue
        }
        const document = await extractDocument(
          this.services.resumes.getPath(artifact.resumeId),
          this.config.get().ai.multimodal,
        )
        const payload =
          typeof message.content === 'string'
            ? (JSON.parse(message.content) as Record<string, unknown>)
            : { result: message.content }
        payload[artifact.textField] = document.text
        if (!document.text && !document.visuals.length)
          payload.documentNotice = '没有提取到可用的文字或视觉内容，不得猜测文档内容。'
        if (document.omittedVisuals)
          payload.visualNotice = `另有 ${document.omittedVisuals} 页或图片未加入模型上下文。`
        result.push(
          new ToolMessage({
            id: message.id,
            name: message.name,
            content: JSON.stringify(payload),
            tool_call_id: message.tool_call_id,
            status: message.status,
            artifact: message.artifact,
            additional_kwargs: message.additional_kwargs,
            response_metadata: message.response_metadata,
          }),
        )
        toolVisuals.push(...this.visualParts(document.visuals, `简历 ${artifact.resumeId}`))
        continue
      }
      flushToolVisuals()
      if (!(message instanceof HumanMessage) || typeof message.content !== 'string') {
        result.push(message)
        continue
      }
      const ids = [...message.content.matchAll(ATTACHMENT_MARKER)].map((match) => match[1])
      if (!ids.length) {
        result.push(message)
        continue
      }
      let text = message.content
      const visuals: ModelContentPart[] = []
      for (const id of ids) {
        try {
          const content = await this.files.content(
            id,
            conversationId,
            this.config.get().ai.multimodal,
          )
          if (content.kind === 'document') {
            if (content.document.text) text += `\n\n[附件 ${id} 提取文字]\n${content.document.text}`
            if (!content.document.text && !content.document.visuals.length)
              text += `\n\n[附件 ${id} 未提取到可用内容，请勿猜测其内容]`
            if (content.document.omittedVisuals)
              text += `\n[附件 ${id} 另有 ${content.document.omittedVisuals} 页或图片未加入模型上下文]`
            visuals.push(...this.visualParts(content.document.visuals, `附件 ${id}`))
          } else if (this.config.get().ai.multimodal)
            visuals.push({ type: 'image_url', image_url: { url: content.dataUrl } })
        } catch (error) {
          captureError(error, { operation: 'agent.attachment-read' })
          text += `\n[附件 ${id} 未提取到可用内容，请勿猜测其内容]`
        }
      }
      result.push(
        new HumanMessage({
          id: message.id,
          content: visuals.length ? [{ type: 'text', text }, ...visuals] : text,
        }),
      )
    }
    flushToolVisuals()
    return result
  }

  private visualParts(visuals: DocumentVisual[], source: string): ModelContentPart[] {
    return visuals.flatMap((visual) => [
      { type: 'text', text: `[${source} · ${visual.label}]` },
      {
        type: 'image_url',
        image_url: { url: `data:${visual.mimeType};base64,${visual.data.toString('base64')}` },
      },
    ])
  }
}
