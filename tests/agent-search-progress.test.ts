import {
  functionCall,
  responseEvents,
  type FixtureRequest,
} from '../scripts/responses-test-fixture.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { AIMessage, ToolMessage } from '@langchain/core/messages'
import { discoveryProgressInTurn, waitForDiscoveryRun } from '../src/main/agent/discovery-tools'
import { searchSummary } from '../src/main/mcp/discovery'
import { AgentMcpClient } from '../src/main/agent/mcp-client'
import { AgentService } from '../src/main/agent/service'
import { ConfigService } from '../src/main/config'
import { createServiceContainer } from '../src/main/service-container'
import { readToolObject, type SearchRun, type SourceState } from '../src/shared/job-discovery'
import type { AgentEvent } from '../src/shared/types'

const runId = '22222222-2222-4222-8222-222222222222'
const query = { keyword: 'Java', city: '', platforms: ['boss'] as const }

function run(state: SearchRun['state'], sourceState: SourceState): SearchRun {
  return {
    id: runId,
    requestId: 'search-test',
    query: { ...query, platforms: [...query.platforms] },
    state,
    createdAt: 1,
    updatedAt: 1,
    sources: [
      {
        platform: 'boss',
        state: sourceState,
        count: 0,
        batches: 0,
        sourcePage: 0,
        rawCount: 0,
        validCount: 0,
        duplicateCount: 0,
        rejectedCount: 0,
        salaryExcluded: { out_of_range: 0, day: 0, hour: 0, foreign: 0, unknown: 0 },
        cursor: null,
        generation: 1,
        remote: { keyword: query.keyword, city: '', cityCode: '' },
        message: '',
        cachedAt: null,
      },
    ],
  }
}

function enableSearchTimers() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('returns the last snapshot after the local wait budget expires', async () => {
  enableSearchTimers()
  const running = run('running', 'running')
  const read = vi.fn().mockResolvedValue(running)
  const result = waitForDiscoveryRun(JSON.stringify({ item: searchSummary(running) }), read)
  await vi.advanceTimersByTimeAsync(90_000)
  expect(readToolObject(await result)).toEqual({ item: searchSummary(running), wait: 'timed_out' })
  const readCount = read.mock.calls.length
  expect(readCount).toBeGreaterThan(1)
  await vi.advanceTimersByTimeAsync(90_000)
  expect(read).toHaveBeenCalledTimes(readCount)
})

it('returns a human-action source without waiting for unrelated ongoing sources', async () => {
  enableSearchTimers()
  const running = run('running', 'running')
  const blocked = run('running', 'session_expired')
  const read = vi.fn().mockResolvedValue(blocked)
  const result = waitForDiscoveryRun(JSON.stringify({ item: searchSummary(running) }), read)
  await vi.advanceTimersByTimeAsync(1600)
  expect(readToolObject(await result)).toEqual({
    item: searchSummary(blocked),
    wait: 'action_required',
  })
  expect(read).toHaveBeenCalledOnce()
})

it('cancels the local wait before reading any more progress', async () => {
  enableSearchTimers()
  const running = run('running', 'running')
  const read = vi.fn().mockResolvedValue(running)
  const controller = new AbortController()
  const result = waitForDiscoveryRun(
    JSON.stringify({ item: searchSummary(running) }),
    read,
    controller.signal,
  )
  const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' })
  controller.abort()
  await rejected
  await vi.advanceTimersByTimeAsync(90_000)
  expect(read).not.toHaveBeenCalled()
})

type Reply = NonNullable<Parameters<typeof responseEvents>[1]>

function toolReply(calls: { id: string; name: string; args: object }[]): Reply {
  return { items: calls.map(({ id, name, args }) => functionCall(id, name, args)) }
}

function agentFixture(replies: Reply[]) {
  const parent = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(parent, 'jobtrail-agent-search-'))
  const paths = {
    root,
    config: path.join(root, 'config.json'),
    data: path.join(root, 'data'),
    database: path.join(root, 'data', 'zhiji.db'),
    resumes: path.join(root, 'resumes'),
    chatUploads: path.join(root, 'chat-uploads'),
  }
  const container = createServiceContainer(paths, false)
  const config = new ConfigService(paths)
  const baseUrl = 'http://127.0.0.1:12345/v1'
  config.update({ ai: { ...config.get().ai, baseUrl, modelId: 'mock' }, mcp: { enabled: true } })
  const requests: FixtureRequest[] = []
  const events: AgentEvent[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    expect(url).toBe(`${baseUrl}/responses`)
    requests.push(JSON.parse(String(init?.body)))
    const delta = replies[requests.length - 1]
    if (!delta) throw new DOMException('Unexpected model request', 'AbortError')
    return new Response(responseEvents(`search-test-${requests.length}`, delta), {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  })
  const agent = new AgentService(
    paths,
    container.database.db,
    config,
    container.services,
    () => {
      throw new Error('No external MCP server in this test')
    },
    (event) => events.push(event),
  )
  return {
    agent,
    requests,
    events,
    discovery: container.services.discovery,
    async close() {
      await agent.close()
      container.database.close()
      expect(path.dirname(fs.realpathSync(root))).toBe(parent)
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

it('waits in the agent, intercepts repeated progress and makes a single tool-free final response', async () => {
  enableSearchTimers()
  const f = agentFixture([
    toolReply([
      { id: 'start', name: 'start_job_search', args: { requestId: 'search-test', query } },
    ]),
    toolReply([
      ...Array.from({ length: 33 }, (_, i) => ({
        id: 'duplicate-' + i,
        name: 'get_job_search',
        args: { runId },
      })),
      { id: 'duplicate-continue', name: 'continue_job_search', args: { runId } },
      { id: 'duplicate-start', name: 'start_job_search', args: { requestId: 'other-id', query } },
      { id: 'results', name: 'list_discovered_jobs', args: { runId } },
    ]),
    { text: '已汇总搜索结果。' },
    toolReply([{ id: 'later', name: 'get_job_search', args: { runId } }]),
    { text: '已刷新状态。' },
  ])
  const queued = run('queued', 'queued')
  const completed = run('completed', 'completed')
  const read = vi
    .spyOn(f.discovery, 'run')
    .mockResolvedValueOnce(run('running', 'running'))
    .mockResolvedValue(completed)
  const mcp = vi.spyOn(AgentMcpClient.prototype, 'call').mockImplementation(async (name) => {
    if (name === 'start_job_search') return JSON.stringify({ item: searchSummary(queued) })
    if (name === 'list_discovered_jobs') return JSON.stringify({ items: [], total: 0 })
    return JSON.stringify({ item: searchSummary(completed) })
  })
  try {
    const chat = f.agent.create()
    const reply = f.agent.send(chat.id, [{ kind: 'text', text: '查找 Java 岗位' }], [])
    await vi.waitFor(() => expect(mcp).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(1600)
    expect(read).toHaveBeenCalledOnce()
    expect(f.requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1600)
    await reply

    expect(read).toHaveBeenCalledTimes(2)
    expect(mcp.mock.calls.map(([name]) => name)).toEqual([
      'start_job_search',
      'list_discovered_jobs',
    ])
    expect(f.requests).toHaveLength(3)
    expect(
      readToolObject(
        f.requests[1].input.filter(({ type }) => type === 'function_call_output').at(-1)?.output,
      ),
    ).toEqual({ item: searchSummary(completed), wait: 'finished' })
    expect(f.requests[2].tools).toBeUndefined()
    const history = await f.agent.history(chat.id)
    expect(history.messages.at(-1)).toMatchObject({ role: 'assistant', text: '已汇总搜索结果。' })
    expect(history.messages.filter(({ role }) => role === 'tool')).toHaveLength(37)
    expect(
      history.messages.filter(
        (m) =>
          m.role === 'tool' &&
          m.name === 'get_job_search' &&
          readToolObject(m.result)?.progress === 'already_read',
      ),
    ).toHaveLength(33)

    await expect(
      f.agent.discoveryContinuation(chat.id, { platform: 'boss', runId }),
    ).resolves.toEqual([{ kind: 'text', text: expect.stringContaining(runId) }])
    const otherChat = f.agent.create()
    await expect(
      f.agent.discoveryContinuation(otherChat.id, { platform: 'boss', runId }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    await expect(
      f.agent.discoveryContinuation(chat.id, { platform: 'liepin', runId }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })

    await f.agent.send(chat.id, [{ kind: 'text', text: '刷新搜索进度' }], [])
    expect(mcp.mock.calls.at(-1)?.[0]).toBe('get_job_search')
    expect(f.requests).toHaveLength(5)
  } finally {
    await f.close()
  }
})

it('lets the agent continue a finished search once and use saved jobs after a wait timeout', async () => {
  enableSearchTimers()
  const f = agentFixture([
    toolReply([{ id: 'check', name: 'get_job_search', args: { runId } }]),
    toolReply([{ id: 'continue', name: 'continue_job_search', args: { runId } }]),
    toolReply([{ id: 'results', name: 'list_discovered_jobs', args: { runId } }]),
    { text: '续查仍在进行，已返回当前结果。' },
  ])
  const running = run('running', 'running')
  vi.spyOn(f.discovery, 'run').mockResolvedValue(running)
  const mcp = vi.spyOn(AgentMcpClient.prototype, 'call').mockImplementation(async (name) => {
    if (name === 'get_job_search')
      return JSON.stringify({ item: searchSummary(run('partial', 'partial')) })
    if (name === 'continue_job_search') return JSON.stringify({ item: searchSummary(running) })
    return JSON.stringify({ items: [], total: 0 })
  })
  try {
    const chat = f.agent.create()
    const reply = f.agent.send(chat.id, [{ kind: 'text', text: '沿用原任务续查岗位' }], [])
    await vi.waitFor(() => expect(mcp).toHaveBeenCalledTimes(2))
    expect(f.requests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(90_000)
    await reply
    expect(f.requests).toHaveLength(4)
    expect(mcp.mock.calls.map(([name]) => name)).toEqual([
      'get_job_search',
      'continue_job_search',
      'list_discovered_jobs',
    ])
    expect(
      readToolObject(
        f.requests[2].input.filter(({ type }) => type === 'function_call_output').at(-1)?.output,
      ),
    ).toEqual({ item: searchSummary(running), wait: 'timed_out' })
  } finally {
    await f.close()
  }
})

it('cancels an agent search wait without another model request', async () => {
  enableSearchTimers()
  const f = agentFixture([toolReply([{ id: 'check', name: 'get_job_search', args: { runId } }])])
  const running = run('running', 'running')
  const read = vi.spyOn(f.discovery, 'run').mockResolvedValue(running)
  const mcp = vi
    .spyOn(AgentMcpClient.prototype, 'call')
    .mockResolvedValue(JSON.stringify({ item: searchSummary(running) }))
  try {
    const chat = f.agent.create()
    const reply = f.agent.send(chat.id, [{ kind: 'text', text: '查看搜索进度' }], [])
    await vi.waitFor(() => expect(mcp).toHaveBeenCalledOnce())
    const readsAtCancel = read.mock.calls.length
    f.agent.cancel(chat.id)
    await reply
    await vi.advanceTimersByTimeAsync(90_000)
    expect(read).toHaveBeenCalledTimes(readsAtCancel)
    expect(f.requests).toHaveLength(1)
    expect(f.events).toContainEqual(
      expect.objectContaining({ kind: 'error', errorCode: 'AGENT_CANCELLED' }),
    )
  } finally {
    await f.close()
  }
})

it('reads one preview via MCP only after local progress finishes, without exposing raw sources', async () => {
  enableSearchTimers()
  const f = agentFixture([
    toolReply([{ id: 'preview', name: 'get_job_search', args: { runId, includePreview: true } }]),
    { text: '未找到岗位。' },
  ])
  const finished = run('completed', 'completed')
  finished.sources[0].cursor = 'private-cursor'
  finished.sources[0].message = 'private-evidence'
  const read = vi.spyOn(f.discovery, 'run').mockResolvedValue(finished)
  const preview = { viewId: runId, items: [], total: 0, page: 1, pageSize: 10, hasMore: false }
  const mcp = vi
    .spyOn(AgentMcpClient.prototype, 'call')
    .mockImplementation(async (name) =>
      JSON.stringify(
        name === 'get_job_search' ? { item: searchSummary(run('running', 'running')) } : preview,
      ),
    )
  try {
    const chat = f.agent.create()
    const reply = f.agent.send(chat.id, [{ kind: 'text', text: '查看最新进度和前十个岗位' }], [])
    await vi.waitFor(() => expect(mcp).toHaveBeenCalledOnce())
    expect(mcp.mock.calls[0].slice(0, 2)).toEqual(['get_job_search', { runId }])
    expect(f.requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1600)
    await reply
    expect(read).toHaveBeenCalledOnce()
    expect(mcp).toHaveBeenCalledTimes(2)
    expect(mcp.mock.calls[1].slice(0, 2)).toEqual([
      'list_discovered_jobs',
      { runId, page: 1, pageSize: 10, sort: 'relevance' },
    ])
    const output = f.requests[1].input.find(({ type }) => type === 'function_call_output')?.output
    expect(readToolObject(output)).toEqual({
      item: searchSummary(finished),
      wait: 'finished',
      preview,
    })
    expect(output).not.toContain('private-')
  } finally {
    await f.close()
  }
})

it('preserves preview errors, skips preview after abort and omits wait for a stopped run', async () => {
  const result = JSON.stringify({ item: searchSummary(run('partial', 'session_expired')) })
  const read = vi.fn()
  const error = JSON.stringify({ ok: false, error: { code: 'NOT_FOUND' } })
  const preview = vi.fn().mockResolvedValue(error)
  expect(await waitForDiscoveryRun(result, read, undefined, preview)).toBe(error)
  expect(await waitForDiscoveryRun(result, read)).toBe(result)
  await expect(
    waitForDiscoveryRun(result, read, AbortSignal.abort(), preview),
  ).rejects.toMatchObject({ name: 'AbortError' })
  expect(read).not.toHaveBeenCalled()
  expect(preview).toHaveBeenCalledOnce()
})

it('deduplicates equivalent starts across platform order but keeps distinct city and salary queries', () => {
  const task = run('completed', 'completed')
  task.query.platforms.push('nowcoder')
  task.sources.push({ ...task.sources[0], platform: 'nowcoder' })
  const name = 'start_job_search'
  const budget = discoveryProgressInTurn([
    new AIMessage({
      content: '',
      tool_calls: [{ name, id: 'first', args: { requestId: 'before', query: task.query } }],
    }),
    new ToolMessage({
      tool_call_id: 'first',
      content: JSON.stringify({ item: searchSummary(task) }),
    }),
  ])
  const reordered = { keyword: ' Java ', platforms: ['nowcoder', 'boss'] }
  const check = (query: Record<string, unknown>, requestId = 'after') =>
    budget.alreadyRead({ name, args: { requestId, query } })
  expect(check(reordered)).toBe(true)
  expect(check({ ...reordered, city: '北京' })).toBe(false)
  expect(check({ ...reordered, salaryMin: 15000 })).toBe(false)
  expect(check({ ...reordered, city: '北京' }, 'before')).toBe(true)
})

it('reports an oversized preview instead of presenting partial text as complete jobs', async () => {
  const item = searchSummary(run('completed', 'completed'))
  const truncated = JSON.stringify({
    truncated: true,
    notice: '工具结果过大',
    preview: '{"items":[',
  })
  expect(
    await waitForDiscoveryRun(JSON.stringify({ item }), vi.fn(), undefined, async () => truncated),
  ).toBe(truncated)
})
