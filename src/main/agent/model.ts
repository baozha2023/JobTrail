import {
  ChatOpenAI,
  OpenAIClient,
  convertMessagesToResponsesInput,
  type ChatOpenAICallOptions,
  type ChatOpenAIFields,
} from '@langchain/openai'
import {
  AIMessage,
  type BaseMessage,
  type MessageContent,
  type UsageMetadata,
} from '@langchain/core/messages'
import { z } from 'zod'
import type { AppConfig } from '../../shared/types'
import { AppServiceError } from '../services/errors'
import { countMessageTokens, countTextTokens } from './token-count'

export class AgentModel extends ChatOpenAI {
  constructor(fields?: ChatOpenAIFields) {
    super(fields)
    this.responses.getNumTokens = this.getNumTokens
    this.responses.getNumTokensFromMessages = this.getNumTokensFromMessages
  }

  override getNumTokens = async (content: MessageContent) => countTextTokens(this.model, content)
  override getNumTokensFromMessages = async (messages: BaseMessage[]) =>
    countMessageTokens(this.model, messages)

  override withConfig(config: Partial<ChatOpenAICallOptions>): AgentModel {
    // ChatOpenAI.withConfig constructs a base instance and would lose the local counter.
    const model = new AgentModel(this.fields)
    model.defaultOptions = { ...this.defaultOptions, ...config }
    return model
  }

  override bindTools(...args: Parameters<ChatOpenAI['bindTools']>): AgentModel {
    // LangChain binds the normalized tool definitions via our withConfig override.
    return super.bindTools(...args) as AgentModel
  }

  async countInputTokens(messages: BaseMessage[], signal?: AbortSignal): Promise<number> {
    const {
      model,
      instructions,
      tools,
      reasoning,
      text,
      truncation,
      tool_choice,
      parallel_tool_calls,
    } = this.responses.invocationParams(this.defaultOptions)
    const input = convertMessagesToResponsesInput({ messages, model: this.model, zdrEnabled: true })
    const client = new OpenAIClient({
      apiKey: this.fields?.apiKey as string,
      ...this.fields?.configuration,
    })
    try {
      const result = await client.responses.inputTokens.count(
        {
          model,
          input,
          instructions,
          tools,
          reasoning,
          text,
          truncation: truncation ?? undefined,
          tool_choice,
          parallel_tool_calls,
        },
        { signal },
      )
      return tokenCount.parse(result.input_tokens)
    } catch (error) {
      throw responsesError(error)
    }
  }

  override async invoke(...args: Parameters<ChatOpenAI['invoke']>) {
    try {
      return await super.invoke(...args)
    } catch (error) {
      throw responsesError(error)
    }
  }
}

export function createAgentModel(ai: AppConfig['ai'], maxTokens?: number): AgentModel {
  if (!ai.modelId) throw new AppServiceError('VALIDATION_ERROR', '请先在设置中填写 AI 模型 ID')
  const endpoint = new URL(ai.baseUrl)
  if (!['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) && !ai.apiKey.trim())
    throw new AppServiceError('AI_API_KEY_EMPTY', '当前 API Key 为空')
  return new AgentModel({
    model: ai.modelId,
    apiKey: ai.apiKey || 'local',
    useResponsesApi: true,
    zdrEnabled: true,
    streaming: true,
    streamUsage: true,
    maxTokens,
    modelKwargs: { include: ['reasoning.encrypted_content'] },
    configuration: { baseURL: ai.baseUrl },
  })
}

const tokenCount = z.int().nonnegative()
const responsesUsage = z.object({
  input_tokens: tokenCount,
  output_tokens: tokenCount,
  total_tokens: tokenCount,
  input_tokens_details: z.object({ cached_tokens: tokenCount.optional() }).nullish(),
  output_tokens_details: z.object({ reasoning_tokens: tokenCount.optional() }).nullish(),
})

export function reportedResponsesUsage(response: AIMessage): UsageMetadata | undefined {
  // LangChain's synthesized usage fills missing totals with zero. The SSE terminal
  // event preserves the endpoint's actual usage object, including a null value.
  const parsed = responsesUsage.safeParse(response.response_metadata.usage)
  if (!parsed.success) return undefined
  const { input_tokens, output_tokens, total_tokens, input_tokens_details, output_tokens_details } =
    parsed.data
  return {
    input_tokens,
    output_tokens,
    total_tokens,
    input_token_details: { cache_read: input_tokens_details?.cached_tokens },
    output_token_details: { reasoning: output_tokens_details?.reasoning_tokens },
  }
}

export function requireCompletedResponse(response: AIMessage): void {
  if (response.response_metadata.status !== 'completed')
    throw new AppServiceError('AI_RESPONSE_INCOMPLETE', '模型回复未完整结束')
}

export function checkpointResponse(response: AIMessage, usage?: UsageMetadata): AIMessage {
  const output: unknown = response.response_metadata.output
  const items = Array.isArray(output)
    ? output.filter((item: unknown) => {
        if (!item || typeof item !== 'object' || !('type' in item)) return false
        return (
          item.type === 'message' ||
          item.type === 'function_call' ||
          (item.type === 'reasoning' && 'encrypted_content' in item && !!item.encrypted_content)
        )
      })
    : []
  return new AIMessage({
    id: response.id,
    content: response.text,
    tool_calls: response.tool_calls,
    usage_metadata: usage,
    response_metadata: items.length ? { output: items } : {},
  })
}

function responsesError(error: unknown): unknown {
  if (!(error instanceof OpenAIClient.APIError)) return error
  // The endpoint may echo input text or encrypted items in the SDK's message.
  // Keep the error as the cause with its status, without logging that response body.
  if (error.status !== undefined) error.message = 'Responses API request failed'
  const options = { cause: error }
  if (error.code === 'context_length_exceeded')
    return new AppServiceError('AI_CONTEXT_LIMIT', '模型输入超出上下文窗口', undefined, options)
  if (error.code === 'model_not_found')
    return new AppServiceError('AI_MODEL_NOT_FOUND', '模型端点找不到该模型', undefined, options)
  if (error.status === 401 || error.status === 403)
    return new AppServiceError('AI_AUTH_FAILED', '模型端点鉴权失败', undefined, options)
  if (error.status === 404 || error.status === 405 || error.status === 501)
    return new AppServiceError(
      'AI_ENDPOINT_UNSUPPORTED',
      '模型端点不支持所需的 Responses API',
      undefined,
      options,
    )
  return error
}
