import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages'
import {
  type JobQuery,
  needsHumanAction,
  readToolObject,
  startSearchSchema,
  type SearchRun,
} from '../../shared/job-discovery'
import { wait } from '../discovery/async-control'
import {
  jobPageOutput,
  searchOutput,
  searchSummary,
  searchSummarySchema,
  type SearchSummary,
} from '../mcp/discovery'
import { serializeMcpResult } from './mcp-client'

const SEARCH_WAIT_MS = 90_000
const SEARCH_PROGRESS_INTERVAL_MS = 1_600
const PROGRESS_ALREADY_READ = 'already_read'

export const discoveryProgressTools: ReadonlySet<string> = new Set([
  'start_job_search',
  'continue_job_search',
  'get_job_search',
])

type ToolCall = NonNullable<AIMessage['tool_calls']>[number]

function isSearching(run: SearchSummary): boolean {
  return run.state === 'queued' || run.state === 'running'
}

export async function waitForDiscoveryRun(
  result: string,
  read: (id: string) => Promise<SearchRun>,
  signal: AbortSignal = new AbortController().signal,
  preview?: (id: string) => Promise<string>,
): Promise<string> {
  signal.throwIfAborted()
  const response = readToolObject(result)
  if (!response?.item) return result
  let { item } = searchOutput.parse(response)
  if (!preview && !isSearching(item)) return result
  let outcome: 'action_required' | 'finished' | 'timed_out' | undefined
  if (isSearching(item)) {
    const deadline = performance.now() + SEARCH_WAIT_MS
    while (isSearching(item) && !item.sources.some((source) => needsHumanAction(source.state))) {
      const remaining = deadline - performance.now()
      if (remaining <= 0) break
      await wait(Math.min(SEARCH_PROGRESS_INTERVAL_MS, remaining), signal)
      if (performance.now() >= deadline) break
      item = searchSummary(await read(item.id))
      signal.throwIfAborted()
    }
    outcome = item.sources.some((source) => needsHumanAction(source.state))
      ? 'action_required'
      : isSearching(item)
        ? 'timed_out'
        : 'finished'
  }

  const progress = { item, wait: outcome }
  if (!preview) return JSON.stringify(progress)
  // Create just one view, after the wait. Keep errors and truncation notices intact.
  const page = await preview(item.id)
  signal.throwIfAborted()
  const content = readToolObject(page)
  if (content?.ok === false || content?.truncated === true) return page
  return serializeMcpResult({ ...progress, preview: jobPageOutput.parse(content) })
}

function queryKey(query: JobQuery) {
  return JSON.stringify({ ...query, platforms: [...query.platforms].sort() })
}

export function discoveryProgressInTurn(messages: readonly BaseMessage[]) {
  const calls = new Map<string, ToolCall>()
  const starts = new Set<string>()
  const checked = new Set<string>()
  const waitedOrStarted = new Set<string>()
  const searchQueries = new Set<string>()
  let finalizing = false
  // A follow-up user message starts a new budget. Tool results already in the
  // current turn also enforce the budget after a confirmation interrupt.
  let start = messages.length
  while (start > 0 && !(messages[start - 1] instanceof HumanMessage)) start--
  for (const message of messages.slice(start)) {
    if (message instanceof AIMessage) {
      for (const call of message.tool_calls ?? []) {
        if (call.id && discoveryProgressTools.has(call.name)) calls.set(call.id, call)
      }
    } else if (message instanceof ToolMessage) {
      const call = calls.get(message.tool_call_id)
      if (!call) continue
      const result = readToolObject(message.content)
      if (result?.progress === PROGRESS_ALREADY_READ) {
        finalizing = true
        continue
      }
      const { requestId, runId } = call.args
      if (call.name === 'start_job_search' && typeof requestId === 'string')
        starts.add(requestId.trim())
      const item = searchSummarySchema.safeParse(result?.item).data
      const id = typeof runId === 'string' ? runId : item?.id
      if (!id) continue
      checked.add(id)
      if (call.name !== 'get_job_search' || result?.wait || !item) {
        waitedOrStarted.add(id)
        if (item) searchQueries.add(queryKey(item.query))
      }
    }
  }
  return {
    finalizing,
    alreadyRead(call: ToolCall): boolean {
      const { runId } = call.args
      if (call.name === 'start_job_search') {
        const start = startSearchSchema.safeParse(call.args)
        return (
          start.success &&
          (starts.has(start.data.requestId) || searchQueries.has(queryKey(start.data.query)))
        )
      }
      if (typeof runId !== 'string') return false
      return (call.name === 'get_job_search' ? checked : waitedOrStarted).has(runId)
    },
  }
}

export function duplicateDiscoveryProgress(call: ToolCall, locale: 'zh-CN' | 'en-US'): ToolMessage {
  const notice =
    locale === 'en-US'
      ? 'Progress for this search was already retrieved in this turn. Answer using the existing results.'
      : '本轮已取得该搜索的进度。请根据已有结果作答。'
  return new ToolMessage({
    name: call.name,
    tool_call_id: call.id!,
    content: JSON.stringify({ progress: PROGRESS_ALREADY_READ, notice }),
  })
}
