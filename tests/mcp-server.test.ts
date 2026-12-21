import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { Command, END, MemorySaver, START, StateGraph, StateSchema } from '@langchain/langgraph'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { z } from 'zod'
import { callMcpWithConfirmation, serializeMcpResult } from '../src/main/agent/mcp-client'
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio'
import type { AppPaths } from '../src/main/config'
import { ConfigService } from '../src/main/config'
import { createJobTrailMcpServer } from '../src/main/mcp/server'
import { createServiceContainer } from '../src/main/service-container'
import { AppServiceError } from '../src/main/services/errors'
import { chromium } from 'playwright'
import { featureErrors } from '../src/shared/feature-errors'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { preparePersistenceUpgrade } from '../src/main/persistence-migrations'
import { copyV9Database } from './helpers/database-v9'
import { nowcoderResponse } from '../src/main/discovery/adapters/nowcoder/parsing'

describe('JobTrail MCP server', () => {
  let root: string
  let paths: AppPaths
  let config: ConfigService
  let container: ReturnType<typeof createServiceContainer> | undefined
  const secondaryContainers: Array<ReturnType<typeof createServiceContainer>> = []
  const clients: Client[] = []
  const handles: StdioServerHandle[] = []

  it('keeps oversized tool results valid JSON and marks them as truncated', () => {
    const serialized = serializeMcpResult({ value: 'x'.repeat(60_000) })
    const parsed = JSON.parse(serialized) as {
      truncated: boolean
      notice: string
      preview: string
    }
    expect(parsed.truncated).toBe(true)
    expect(parsed.notice).toContain('工具结果过大')
    expect(parsed.preview.length).toBe(48_000)
  })

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobtrail-mcp-'))
    paths = {
      root,
      config: path.join(root, 'config.json'),
      data: path.join(root, 'data'),
      database: path.join(root, 'data', 'zhiji.db'),
      resumes: path.join(root, 'resumes'),
      chatUploads: path.join(root, 'chat-uploads'),
    }
    config = new ConfigService(paths)
    container = createServiceContainer(paths, false, { config })
  })

  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()))
    await Promise.allSettled(handles.splice(0).map((handle) => handle.close()))
    secondaryContainers.splice(0).forEach((item) => item.database.close())
    container?.database.close()
    container = undefined
    fs.rmSync(root, { recursive: true, force: true })
  })

  async function connect(
    modern = false,
    confirmation: 'accept' | 'decline' | 'cancel' = 'accept',
    onElicitation?: () => void,
    supportsConfirmation = true,
  ) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const handle = serveStdio(
      () =>
        createJobTrailMcpServer({
          version: '0.4.0-test',
          unitOfWork: container!.unitOfWork,
          services: container!.services,
          config,
        }),
      { transport: serverTransport },
    )
    handles.push(handle)
    const client = new Client(
      { name: 'jobtrail-test', version: '1.0.0' },
      {
        capabilities: supportsConfirmation ? { elicitation: {} } : {},
        versionNegotiation: { mode: modern ? { pin: '2026-07-28' } : 'legacy' },
      },
    )
    if (supportsConfirmation) {
      client.setRequestHandler('elicitation/create', async () => {
        onElicitation?.()
        return { action: confirmation }
      })
    }
    await client.connect(clientTransport)
    expect(client.getProtocolEra()).toBe(modern ? 'modern' : 'legacy')
    expect(client.getNegotiatedProtocolVersion()).toBe(modern ? '2026-07-28' : '2025-11-25')
    clients.push(client)
    return client
  }

  async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args })
    expect(result.isError, `${name} returned ${JSON.stringify(result.content)}`).not.toBe(true)
    return result.structuredContent as Record<string, unknown>
  }

  it.each([false, true])(
    'reads the immutable nature dictionary and edits company nature (modern=%s)',
    async (modern) => {
      const client = await connect(modern)
      const dictionary = (await call(client, 'list_company_natures')).items as { code: string }[]
      expect(dictionary.map((item) => item.code)).toEqual([
        'state_owned',
        'private',
        'foreign_invested',
        'public_institution',
        'social_organization',
        'other',
      ])
      const company = (
        await call(client, 'create_company', {
          input: { name: 'Nature MCP', companyNature: 'private' },
        })
      ).item as { id: number; companyNature: string | null }
      expect(company.companyNature).toBe('private')
      expect(
        await call(client, 'update_company', { id: company.id, input: { isFavorite: true } }),
      ).toMatchObject({ item: { companyNature: 'private' } })
      const preferences = { keyword: 'Nature MCP', page: 1, pageSize: 10, onlyFavorite: true }
      expect(
        await call(client, 'search_companies', { ...preferences, onlyRead: true }),
      ).toMatchObject({ total: 0, items: [] })
      container!.services.companies.markRead(company.id)
      expect(
        await call(client, 'search_companies', {
          ...preferences,
          onlyRead: true,
          companyNatures: ['private', 'other'],
        }),
      ).toMatchObject({ total: 1, items: [{ id: company.id }] })
      expect(
        await call(client, 'update_company', { id: company.id, input: { companyNature: null } }),
      ).toMatchObject({ item: { companyNature: null } })
      expect(
        await call(client, 'search_companies', {
          keyword: 'Nature MCP',
          page: 1,
          pageSize: 10,
          companyNatures: ['private'],
        }),
      ).toMatchObject({ total: 0 })
      expect(
        await call(client, 'search_companies', {
          keyword: 'Nature MCP',
          page: 1,
          pageSize: 10,
          companyNatures: [],
        }),
      ).toMatchObject({ total: 1 })
      expect(
        (
          await client.callTool({
            name: 'search_companies',
            arguments: { companyNatures: [null] },
          })
        ).isError,
      ).toBe(true)
      expect(
        (await client.listTools()).tools
          .filter((tool) => tool.name.includes('company_nature'))
          .map((tool) => tool.name),
      ).toEqual(['list_company_natures'])
      expect(
        (
          await client.callTool({
            name: 'update_company',
            arguments: { id: company.id, input: { companyNature: 'invalid' } },
          })
        ).isError,
      ).toBe(true)
    },
  )

  it.each([false, true])(
    'shares compact discovery progress, one preview and stable history over modern=%s MCP',
    async (modern) => {
      const discovery = container!.services.discovery
      const repo = discovery.repository
      const client = await connect(modern)
      const names = (await client.listTools()).tools.map((t) => t.name)
      expect(
        names.filter((name) => /job_search|job_platform|discovered_job/.test(name)).sort(),
      ).toEqual([
        'cancel_job_search',
        'continue_job_search',
        'get_discovered_job',
        'get_job_platform_status',
        'get_job_search',
        'list_discovered_jobs',
        'list_job_search_history',
        'save_discovered_job',
        'start_job_search',
      ])
      const current = await discovery.status()
      const boss = current.find((s) => s.platform === 'boss')!
      const status = vi
        .spyOn(discovery, 'status')
        .mockResolvedValue([
          { ...boss, state: 'challenge', checkedAt: 123, evidence: 'private-evidence' },
          ...current.filter((s) => s.platform !== 'boss'),
        ])
      expect(
        await call(client, 'get_job_platform_status', {
          check: true,
          platforms: ['boss'],
          city: '北京',
        }),
      ).toEqual({
        items: [
          {
            platform: 'boss',
            name: 'BOSS 直聘',
            state: 'challenge',
            checkedAt: 123,
            citySupported: true,
            action: 'verify',
          },
        ],
      })
      expect(status).toHaveBeenCalledWith(true)
      expect(
        await call(client, 'get_job_platform_status', { platforms: ['boss'], city: '未收录城市' }),
      ).toMatchObject({ items: [{ citySupported: false }] })
      expect(await call(client, 'get_job_platform_status', { platforms: ['boss'] })).toMatchObject({
        items: [{ citySupported: null }],
      })
      expect(status).toHaveBeenLastCalledWith(false)

      const query = {
        keyword: 'Java',
        city: '北京',
        platforms: ['boss' as const, 'nowcoder' as const],
      }
      const { id: runId, sources } = repo.create(query, randomUUID())
      for (let i = 0; i < 11; i++)
        repo.observe(
          {
            platform: 'boss',
            externalId: 'sample' + i,
            url: 'https://www.zhipin.com/job_detail/sample' + i + '.html',
            title: 'Java ' + i,
            company: '测试公司',
            city: '北京',
            salary: '15-20K',
            experience: '3年',
            education: '本科',
            recruitment: '社招',
            employment: '全职',
            jd: 'private-list-jd',
            detailRead: true,
          },
          runId,
        )
      repo.state(runId, 'partial')
      repo.source(runId, {
        ...sources.find((s) => s.platform === 'boss')!,
        state: 'partial',
        count: 11,
        cursor: 'private-cursor',
        remote: { keyword: 'Java', city: '北京', cityCode: 'internal' },
        message: 'cached_results',
      })
      repo.source(runId, {
        ...sources.find((s) => s.platform === 'nowcoder')!,
        state: 'session_expired',
        message: 'private-message',
      })
      const list = vi.spyOn(discovery, 'list')
      const progress = await call(client, 'get_job_search', { runId })
      expect(progress).toEqual({
        item: {
          id: runId,
          query,
          state: 'partial',
          sources: expect.arrayContaining([
            {
              platform: 'boss',
              state: 'partial',
              count: 11,
              actualCity: '北京',
              action: null,
              reason: 'cached_results',
            },
            {
              platform: 'nowcoder',
              state: 'session_expired',
              count: 0,
              actualCity: null,
              action: 'login',
              reason: null,
            },
          ]),
        },
      })
      expect(list).not.toHaveBeenCalled()
      const result = await client.callTool({
        name: 'get_job_search',
        arguments: { runId, includePreview: true },
      })
      expect(result.content).toEqual([
        { type: 'text', text: JSON.stringify(result.structuredContent) },
      ])
      expect(JSON.stringify(result.content)).not.toMatch(
        /private-|externalId|provenance|missing|cityCode/,
      )
      expect(list).toHaveBeenCalledExactlyOnceWith({
        runId,
        page: 1,
        pageSize: 10,
        sort: 'relevance',
      })
      const { preview } = result.structuredContent as {
        preview: { viewId: string; items: { id: string }[] }
      }
      expect(preview).toMatchObject({ page: 1, pageSize: 10, total: 11, hasMore: true })
      expect(preview.items).toHaveLength(10)
      const page = { runId, viewId: preview.viewId, page: 2, pageSize: 10 }
      const next = await call(client, 'list_discovered_jobs', page)
      expect(next).toMatchObject({
        viewId: preview.viewId,
        page: 2,
        pageSize: 10,
        hasMore: false,
        total: 11,
        items: [{ title: expect.stringContaining('Java') }],
      })
      expect(
        new Set([...preview.items, ...(next.items as { id: string }[])].map((job) => job.id)).size,
      ).toBe(11)
      const other = repo.create({ ...query, keyword: 'Python' }, randomUUID())
      const wrong = await client.callTool({
        name: 'list_discovered_jobs',
        arguments: { ...page, runId: other.id },
      })
      expect(wrong.isError).toBe(true)
      const history = await call(client, 'list_job_search_history')
      expect(history).toMatchObject({ total: 2, pageSize: 20, page: 1, hasMore: false })
      expect(JSON.stringify(history)).not.toMatch(/requestId|cursor|updatedAt|actualCity|private-/)
      expect(await call(client, 'list_job_search_history', { page: 2 })).toEqual({
        items: [],
        page: 2,
        pageSize: 20,
        hasMore: false,
        total: 2,
      })
      const continued = vi.spyOn(discovery, 'continue').mockResolvedValue(repo.run(runId))
      expect(await call(client, 'continue_job_search', { runId })).toEqual(progress)
      expect(continued).toHaveBeenCalledWith(runId)
      const cancelled = vi
        .spyOn(discovery, 'cancel')
        .mockResolvedValue({ ...repo.run(runId), state: 'cancelled' })
      expect(await call(client, 'cancel_job_search', { runId })).toEqual({
        item: { ...(progress.item as object), state: 'cancelled' },
      })
      expect(cancelled).toHaveBeenCalledWith(runId)
      list.mockRejectedValueOnce(new AppServiceError('NOT_FOUND', 'Search removed'))
      const failed = await client.callTool({
        name: 'get_job_search',
        arguments: { runId, includePreview: true },
      })
      expect(failed.isError).toBe(true)
      expect(failed.structuredContent).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    },
  )

  it.each([false, true])(
    'exposes Nowcoder search, history, detail and confirmed saving over modern=%s MCP',
    async (modern) => {
      const discovery = container!.services.discovery,
        query = { keyword: 'Java', city: '上海', platforms: ['nowcoder'] as 'nowcoder'[] },
        run = discovery.repository.create(query, randomUUID())
      const parsed = nowcoderResponse(
        {
          code: 0,
          data: {
            datas: [
              {
                rc_type: 3030,
                data: {
                  id: 30300000146368,
                  recruitType: 0,
                  jobTitle: 'Java 官网岗位',
                  companyName: '合成牛客公司',
                  city: '上海',
                  description: '<p>官网职责</p><p>任职要求</p>',
                  extraInfo: { positionType_var: '校招' },
                },
              },
            ],
            currentPage: 1,
            totalPage: 1,
            totalCount: 1,
          },
        },
        1,
      )
      container!.unitOfWork.run(() => discovery.repository.observe(parsed.jobs[0], run.id))
      const start = vi
          .spyOn(discovery, 'start')
          .mockResolvedValue(discovery.repository.run(run.id)),
        confirm = vi.fn(),
        client = await connect(modern, 'accept', confirm)
      const status = await call(client, 'get_job_platform_status')
      expect(status.items).toEqual(
        expect.arrayContaining([expect.objectContaining({ platform: 'nowcoder' })]),
      )
      const started = await call(client, 'start_job_search', { requestId: randomUUID(), query })
      expect(started).toEqual(await call(client, 'get_job_search', { runId: run.id }))
      expect(JSON.stringify(started)).not.toMatch(/requestId|cursor|generation|salaryExcluded/)
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ query }))
      expect((await call(client, 'list_job_search_history', { page: 1 })).items).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: run.id, query })]),
      )
      const list = await call(client, 'list_discovered_jobs', { runId: run.id })
      const job = (list.items as { id: string; observationId: number }[])[0]
      expect(Object.keys(job).sort()).toEqual([
        'city',
        'company',
        'detailRead',
        'education',
        'experience',
        'id',
        'observationId',
        'platform',
        'possibleDuplicate',
        'removedFromCurrentSearch',
        'salary',
        'savedOpportunityId',
        'title',
      ])
      expect(
        (
          await call(client, 'get_discovered_job', {
            jobId: job.id,
            observationId: job.observationId,
            mode: 'snapshot',
          })
        ).item,
      ).toMatchObject({
        platform: 'nowcoder',
        title: 'Java 官网岗位',
        recruitment: '校招',
        jd: '官网职责\n任职要求',
      })
      const saved = await call(client, 'save_discovered_job', {
        jobId: job.id,
        observationId: job.observationId,
        newCompanyName: '合成牛客公司',
        statusId: container!.services.statuses.list()[0].id,
      })
      expect(confirm).toHaveBeenCalledOnce()
      expect(container!.services.opportunities.get(saved.opportunityId as number)).toMatchObject({
        title: 'Java 官网岗位',
        source: '牛客',
        description: '官网职责\n任职要求',
      })
      const invalid = await client.callTool({
        name: 'start_job_search',
        arguments: { requestId: randomUUID(), query: { ...query, platforms: ['unknown'] } },
      })
      expect(invalid.isError).toBe(true)
      expect(start).toHaveBeenCalledOnce()
    },
  )

  it.each([false, true])(
    'keeps new short-answer defaults private over modern=%s MCP',
    async (modern) => {
      const conversationId = randomUUID()
      container!.database.db
        .prepare(
          'INSERT INTO agent_conversations (id,title,created_at,updated_at) VALUES (?,?,?,?)',
        )
        .run(conversationId, 'Private exam', 1, 1)
      const client = await connect(modern)
      const created = await client.callTool({
        name: 'create_exam_paper',
        arguments: {
          conversationId,
          requestId: 'create-private-exam',
          taskId: 'private-task',
          title: 'Private exam',
          topic: 'TS',
          difficulty: 'Medium',
          counts: { single_choice: 0, true_false: 0, short_answer: 1 },
        },
      })
      expect(created.isError).not.toBe(true)
      const paper = (created.structuredContent as { paper: { id: string } }).paper
      const identity = { conversationId, paperId: paper.id }
      const missing = await client.callTool({
        name: 'append_exam_question',
        arguments: {
          ...identity,
          requestId: 'append-private',
          question: { type: 'short_answer', prompt: 'Explain a promise' },
        },
      })
      expect(missing.isError).toBe(true)
      const added = await client.callTool({
        name: 'append_exam_question',
        arguments: {
          ...identity,
          requestId: 'append-private',
          question: {
            type: 'short_answer',
            prompt: 'Explain a promise',
            defaultAnswer: 'Private default answer.',
          },
        },
      })
      expect(added.isError).not.toBe(true)
      const read = await client.callTool({ name: 'get_exam_paper', arguments: identity })
      expect(read.isError).not.toBe(true)
      expect(read.structuredContent).toMatchObject({
        paper: {
          questions: [{ content: { type: 'short_answer', prompt: 'Explain a promise' } }],
        },
      })
      const completed = await client.callTool({ name: 'complete_exam_paper', arguments: identity })
      expect(completed.isError).not.toBe(true)
      for (const result of [created, added, read, completed]) {
        expect(JSON.stringify(result)).not.toContain('defaultAnswer')
        expect(JSON.stringify(result)).not.toContain('Private default answer.')
      }
      expect(
        container!.database.db
          .prepare('SELECT default_answer FROM exam_questions WHERE paper_id=?')
          .get(paper.id),
      ).toEqual({ default_answer: 'Private default answer.' })
    },
  )

  it('creates and appends exam questions without write confirmation while other writes remain gated', async () => {
    const conversationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    container!.database.db
      .prepare('INSERT INTO agent_conversations (id,title,created_at,updated_at) VALUES (?,?,?,?)')
      .run(conversationId, 'Exam', 1, 1)
    const confirm = vi.fn(),
      client = await connect(false, 'accept', confirm)
    const created = await client.callTool({
      name: 'create_exam_paper',
      arguments: {
        conversationId,
        requestId: 'create-exam',
        taskId: 'task',
        title: 'Exam',
        topic: 'TS',
        difficulty: 'Medium',
        counts: { single_choice: 0, true_false: 1, short_answer: 0 },
      },
    })
    expect(created.isError).not.toBe(true)
    const paper = (created.structuredContent as { paper: { id: string } }).paper
    const added = await client.callTool({
      name: 'append_exam_question',
      arguments: {
        conversationId,
        paperId: paper.id,
        requestId: 'append-one',
        question: { type: 'true_false', prompt: '1=1', correct: true, explanation: 'Identity' },
      },
    })
    expect(added.isError).not.toBe(true)
    const updated = await client.callTool({
      name: 'update_exam_paper',
      arguments: {
        conversationId,
        paperId: paper.id,
        topic: 'Math',
        difficulty: 'Easy',
        counts: { single_choice: 1, true_false: 1, short_answer: 0 },
      },
    })
    expect(updated.isError).not.toBe(true)
    expect(updated.structuredContent).toMatchObject({
      paper: { topic: 'Math', difficulty: 'Easy' },
    })
    for (const locale of ['zh-CN', 'en-US'] as const) {
      config.update({ locale })
      const rejected = await client.callTool({
        name: 'update_exam_paper',
        arguments: {
          conversationId,
          paperId: paper.id,
          counts: { single_choice: 1, true_false: 0, short_answer: 0 },
        },
      })
      expect(rejected.isError).toBe(true)
      expect(rejected.structuredContent).toMatchObject({
        error: {
          code: 'EXAM_COUNTS_TOO_SMALL',
          message:
            locale === 'zh-CN'
              ? '各题型的目标数量不能少于已生成的题目数量'
              : 'The target count for each question type cannot be lower than the number already generated.',
        },
      })
    }
    expect(confirm).not.toHaveBeenCalled()
    await client.callTool({
      name: 'create_status',
      arguments: { input: { label: 'Confirm still required' } },
    })
    expect(confirm).toHaveBeenCalled()
  })

  it.each(['zh-CN', 'en-US'] as const)(
    'returns a localized Edge startup error through MCP (%s)',
    async (locale) => {
      config.update({ locale })
      const launch = vi
        .spyOn(chromium, 'launch')
        .mockRejectedValue(new Error('spawn C:\\Users\\private-user\\Edge\\msedge.exe ENOENT'))
      try {
        const client = await connect()
        const result = await client.callTool({
          name: 'read_web_page',
          arguments: { url: 'https://example.com/', scroll: true },
        })
        expect(result.isError).toBe(true)
        expect(result.structuredContent).toMatchObject({
          error: {
            code: 'WEB_BROWSER_UNAVAILABLE',
            message: featureErrors[locale].WEB_BROWSER_UNAVAILABLE,
            details: { stage: 'render', retryable: false, attempts: 1 },
          },
        })
        expect(JSON.stringify(result)).not.toMatch(/private-user|ENOENT/)
        expect(launch).toHaveBeenCalledOnce()
      } finally {
        launch.mockRestore()
      }
    },
  )

  it('allows reads by default, gates access when disabled, and advertises exactly 52 tools', async () => {
    const client = await connect()
    const listed = await client.listTools()
    expect(listed.tools).toHaveLength(52)
    expect(new Set(listed.tools.map((tool) => tool.name))).toHaveProperty('size', 52)
    expect(
      listed.tools.find((tool) => tool.name === 'read_web_page')?.annotations?.openWorldHint,
    ).toBe(true)
    expect(
      listed.tools.find((tool) => tool.name === 'read_web_page')?.annotations?.readOnlyHint,
    ).toBe(false)
    await call(client, 'list_statuses')
    config.update({ mcp: { enabled: false, requireWriteConfirmation: true } })
    const result = await client.callTool({ name: 'list_statuses', arguments: {} })
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({
      ok: false,
      error: { code: 'MCP_DISABLED' },
    })
  })

  it.each([false, true])(
    'calls the asynchronous web reader over %s MCP protocol',
    async (modern) => {
      config.update({ mcp: { enabled: true, requireWriteConfirmation: true } })
      const web = container!.services.web
      const fetchedAt = Date.now()
      const read = vi.spyOn(web, 'read').mockImplementation(async (input, signal) => {
        expect(signal).toBeInstanceOf(AbortSignal)
        expect(input.url).toBe('https://jobs.example.com/1')
        return {
          sourceUrl: 'https://jobs.example.com/1',
          finalUrl: 'https://jobs.example.com/1',
          fetchedAt,
          title: '岗位详情',
          description: null,
          text: input.cursor ? '任职要求' : '职责',
          nextCursor: input.cursor ? null : 'snapshot-cursor',
          headings: [{ level: 1, text: '岗位详情' }],
          links: [],
          incompleteReason: null,
          warnings: [],
        }
      })
      const client = await connect(modern)
      const first = await call(client, 'read_web_page', { url: 'https://jobs.example.com/1' })
      expect(first).toMatchObject({
        title: '岗位详情',
        text: '职责',
        nextCursor: 'snapshot-cursor',
      })
      expect(
        await call(client, 'read_web_page', {
          url: 'https://jobs.example.com/1',
          cursor: first.nextCursor,
        }),
      ).toMatchObject({ text: '任职要求', nextCursor: null, fetchedAt })
      expect(read).toHaveBeenCalledTimes(2)
    },
  )

  it.each([false, true])(
    'passes web failure details to the agent over %s MCP protocol',
    async (modern) => {
      config.update({ mcp: { enabled: true, requireWriteConfirmation: true } })
      vi.spyOn(container!.services.web, 'read').mockRejectedValue(
        new AppServiceError('WEB_UNAVAILABLE', '网页连接失败', {
          stage: 'fetch',
          attempts: 2,
          retryExhausted: true,
          retryable: false,
        }),
      )
      const client = await connect(modern)
      const result = await client.callTool({
        name: 'read_web_page',
        arguments: { url: 'https://jobs.example.com/' },
      })
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toMatchObject({
        ok: false,
        error: {
          code: 'WEB_UNAVAILABLE',
          details: { stage: 'fetch', attempts: 2, retryExhausted: true },
        },
      })
      expect(JSON.parse(serializeMcpResult(result.structuredContent))).toMatchObject({
        error: { code: 'WEB_UNAVAILABLE', details: { retryExhausted: true } },
      })
    },
  )

  it.each([false, true])(
    'round-trips company locations with confirmation (modern=%s)',
    async (modern) => {
      const confirmation = vi.fn()
      const locations = ['McpLocationFixture 上海', 'McpLocationFixture 北京']
      const locationQuery = { page: 1, pageSize: 50, prefix: 'McpLocationFixture' }
      const client = await connect(modern, 'accept', confirmation)
      const created = (
        await call(client, 'create_company', {
          input: {
            name: 'Locations MCP',
            locations: [` ${locations[1]} `, locations[0], locations[1]],
          },
        })
      ).item as { id: number; locations: string[] }
      expect(created.locations).toEqual(locations)
      expect(confirmation).toHaveBeenCalledOnce()
      expect(
        await call(client, 'search_companies', {
          locations,
          page: 1,
          pageSize: 10,
        }),
      ).toMatchObject({ total: 1, items: [created] })
      expect(
        await call(client, 'update_company', { id: created.id, input: { isFavorite: true } }),
      ).toMatchObject({ item: { locations: created.locations } })
      const declined = await connect(modern, 'decline')
      expect(
        (
          await declined.callTool({
            name: 'update_company',
            arguments: { id: created.id, input: { locations: ['McpLocationFixture 杭州'] } },
          })
        ).isError,
      ).toBe(true)
      expect(container!.services.companies.searchLocations(locationQuery).items).toEqual(locations)
      expect(
        await call(client, 'update_company', { id: created.id, input: { locations: [] } }),
      ).toMatchObject({ item: { locations: [] } })
      expect(container!.services.companies.searchLocations(locationQuery).items).toEqual([])
    },
  )

  it('executes local business tools through application services', async () => {
    config.update({ mcp: { enabled: true, requireWriteConfirmation: true } })
    const client = await connect(true)

    const statuses = (await call(client, 'list_statuses')).items as Array<{ id: number }>
    await call(client, 'get_status', { id: statuses[0].id })
    const status = (await call(client, 'create_status', { input: { label: 'MCP 状态' } })).item as {
      id: number
    }
    await call(client, 'update_status', { id: status.id, input: { label: 'MCP 状态更新' } })
    const statusOrder = [status.id, ...statuses.map((item) => item.id)]
    await call(client, 'reorder_statuses', { order: statusOrder })

    const industries = (await call(client, 'list_industries')).items as Array<{
      id: number
      parentId: number | null
    }>
    await call(client, 'get_industry', { id: industries[0].id })
    const industry = (
      await call(client, 'create_industry', {
        input: { name: 'MCP 行业', parentId: industries[0].id },
      })
    ).item as { id: number }
    await call(client, 'update_industry', { id: industry.id, input: { name: 'MCP 行业更新' } })
    await call(client, 'reorder_industries', {
      parentId: industries[0].id,
      order: [
        industry.id,
        ...industries.filter((item) => item.parentId === industries[0].id).map((item) => item.id),
      ],
    })

    const company = (
      await call(client, 'create_company', {
        input: { name: 'MCP 公司', industryIds: [industry.id], aliases: ['MCP'] },
      })
    ).item as { id: number }
    const companyPage = await call(client, 'search_companies', {
      keyword: 'MCP',
      page: 1,
      pageSize: 10,
    })
    expect(companyPage).toMatchObject({ page: 1, pageSize: 10, total: 1 })
    await call(client, 'list_companies', { page: 1, pageSize: 10 })
    await call(client, 'get_company', { id: company.id })
    await call(client, 'mark_company_read', { id: company.id })
    await call(client, 'update_company', { id: company.id, input: { isFavorite: true } })

    const sourcePath = path.join(root, 'resume.pdf')
    fs.writeFileSync(sourcePath, 'mcp resume')
    const resume = (
      await call(client, 'import_resume_version', { sourcePath, name: 'MCP 简历', note: '测试' })
    ).item as { id: number }
    await call(client, 'list_resume_versions')
    await call(client, 'get_resume_version', { id: resume.id })
    await call(client, 'update_resume_version', { id: resume.id, input: { note: '已更新' } })
    await call(client, 'reorder_resume_versions', { order: [resume.id] })

    const opportunity = (
      await call(client, 'create_opportunity', {
        input: {
          companyId: company.id,
          title: 'MCP 工程师',
          statusId: status.id,
          resumeVersionId: resume.id,
        },
      })
    ).item as { id: number }
    const opportunityPage = await call(client, 'search_opportunities', {
      query: { search: 'MCP', page: 1, pageSize: 10 },
    })
    expect(opportunityPage).toMatchObject({ page: 1, pageSize: 10, total: 1 })
    await call(client, 'get_opportunity', { id: opportunity.id })
    await call(client, 'update_opportunity', { id: opportunity.id, input: { location: '上海' } })
    await call(client, 'change_opportunity_status', {
      id: opportunity.id,
      statusId: statuses[0].id,
    })

    const startAt = Date.now() + 60_000
    const event = (
      await call(client, 'create_calendar_event', {
        input: {
          opportunityId: opportunity.id,
          title: 'MCP 面试',
          eventType: '面试',
          startAt,
          endAt: startAt + 3_600_000,
          timezone: 'Asia/Shanghai',
        },
      })
    ).item as { id: number }
    await call(client, 'list_calendar_events', {
      range: { startAt: startAt - 1, endAt: startAt + 4_000_000 },
    })
    await call(client, 'get_calendar_event', { id: event.id })
    await call(client, 'update_calendar_event', { id: event.id, input: { location: '线上' } })
    await call(client, 'delete_calendar_event', { id: event.id })
    await call(client, 'delete_opportunity', { id: opportunity.id })
    await call(client, 'delete_resume_version', { id: resume.id })
    await call(client, 'delete_company', { id: company.id })
    await call(client, 'delete_industry', { id: industry.id })
    await call(client, 'delete_status', { id: status.id })
  })

  it('supports modern input-required confirmation and cancellation without writes', async () => {
    config.update({ mcp: { enabled: true, requireWriteConfirmation: true } })
    const acceptingClient = await connect(true, 'accept')
    await call(acceptingClient, 'create_status', { input: { label: '已确认' } })
    expect(container!.services.statuses.list().some((item) => item.label === '已确认')).toBe(true)

    const decliningClient = await connect(true, 'decline')
    const result = await decliningClient.callTool({
      name: 'create_status',
      arguments: { input: { label: '已拒绝' } },
    })
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ cancelled: true })
    expect(container!.services.statuses.list().some((item) => item.label === '已拒绝')).toBe(false)
  })

  it('keeps built-in agent writes pending until LangGraph resumes the exact MCP preview', async () => {
    config.update({ mcp: { enabled: true, requireWriteConfirmation: true } })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    handles.push(
      serveStdio(
        () =>
          createJobTrailMcpServer({
            version: '0.7.0-test',
            unitOfWork: container!.unitOfWork,
            services: container!.services,
            config,
          }),
        { transport: serverTransport },
      ),
    )
    const client = new Client(
      { name: 'agent-test', version: '0.7.0' },
      {
        capabilities: { elicitation: {} },
        inputRequired: { autoFulfill: false },
        versionNegotiation: { mode: { pin: '2026-07-28' } },
      },
    )
    await client.connect(clientTransport)
    clients.push(client)
    const graph = new StateGraph(new StateSchema({ result: z.string().optional() }))
      .addNode('write', async () => ({
        result: await callMcpWithConfirmation(
          client,
          'create_status',
          { input: { label: '图确认状态' } },
          () => config.reload().mcp.requireWriteConfirmation,
        ),
      }))
      .addEdge(START, 'write')
      .addEdge('write', END)
      .compile({ checkpointer: new MemorySaver() })
    const thread = { configurable: { thread_id: 'agent-write' } }
    await graph.invoke({}, thread)
    expect(container!.services.statuses.list().some((item) => item.label === '图确认状态')).toBe(
      false,
    )
    const snapshot = await graph.getState(thread)
    const preview = snapshot.tasks[0].interrupts[0].value as {
      fingerprint: string
      message: string
    }
    expect(preview.message).toContain('图确认状态')
    await graph.invoke(
      new Command({ resume: { approved: true, fingerprint: preview.fingerprint } }),
      thread,
    )
    expect(
      container!.services.statuses.list().filter((item) => item.label === '图确认状态'),
    ).toHaveLength(1)
  })

  it('asks again when the MCP preview changes before the built-in agent resumes', async () => {
    config.update({ mcp: { enabled: true, requireWriteConfirmation: true } })
    const target = container!.services.statuses.create({ label: '原状态' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    handles.push(
      serveStdio(
        () =>
          createJobTrailMcpServer({
            version: '0.7.0-test',
            unitOfWork: container!.unitOfWork,
            services: container!.services,
            config,
          }),
        { transport: serverTransport },
      ),
    )
    const client = new Client(
      { name: 'agent-test', version: '0.7.0' },
      {
        capabilities: { elicitation: {} },
        inputRequired: { autoFulfill: false },
        versionNegotiation: { mode: { pin: '2026-07-28' } },
      },
    )
    await client.connect(clientTransport)
    clients.push(client)
    const graph = new StateGraph(new StateSchema({ result: z.string().optional() }))
      .addNode('write', async () => ({
        result: await callMcpWithConfirmation(
          client,
          'update_status',
          { id: target.id, input: { label: '最终状态' } },
          () => config.reload().mcp.requireWriteConfirmation,
        ),
      }))
      .addEdge(START, 'write')
      .addEdge('write', END)
      .compile({ checkpointer: new MemorySaver() })
    const thread = { configurable: { thread_id: 'agent-stale' } }
    await graph.invoke({}, thread)
    const first = (await graph.getState(thread)).tasks[0].interrupts[0].value as {
      fingerprint: string
    }
    container!.services.statuses.update(target.id, { label: '并发更新' })
    await graph.invoke(
      new Command({ resume: { approved: true, fingerprint: first.fingerprint } }),
      thread,
    )
    const second = (await graph.getState(thread)).tasks[0].interrupts[0].value as {
      fingerprint: string
      message: string
    }
    expect(second.fingerprint).not.toBe(first.fingerprint)
    expect(second.message).toContain('并发更新')
    expect(container!.services.statuses.get(target.id).label).toBe('并发更新')
    await graph.invoke(
      new Command({ resume: { approved: true, fingerprint: second.fingerprint } }),
      thread,
    )
    expect(container!.services.statuses.get(target.id).label).toBe('最终状态')
  })

  async function freshClient(): Promise<Client> {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    handles.push(
      serveStdio(
        () =>
          createJobTrailMcpServer({
            version: '0.7.0-test',
            unitOfWork: container!.unitOfWork,
            services: container!.services,
            config,
          }),
        { transport: serverTransport },
      ),
    )
    const client = new Client(
      { name: 'agent-test', version: '0.7.0' },
      {
        capabilities: { elicitation: {} },
        inputRequired: { autoFulfill: false },
        versionNegotiation: { mode: { pin: '2026-07-28' } },
      },
    )
    await client.connect(clientTransport)
    clients.push(client)
    return client
  }
  function approvalGraph(
    client: Client,
    db: InstanceType<typeof Database>,
    tool: string,
    args: Record<string, unknown>,
  ) {
    return new StateGraph(new StateSchema({ result: z.string().optional() }))
      .addNode('write', async () => ({
        result: await callMcpWithConfirmation(
          client,
          tool,
          args,
          () => config.reload().mcp.requireWriteConfirmation,
        ),
      }))
      .addEdge(START, 'write')
      .addEdge('write', END)
      .compile({ checkpointer: new SqliteSaver(db) })
  }

  it('revalidates a pending approval with a fresh MCP server after restart', async () => {
    config.update({ mcp: { enabled: true, requireWriteConfirmation: true } })
    const compile = (client: Client) =>
      approvalGraph(client, container!.database.db, 'create_status', {
        input: { label: '重启后确认' },
      })
    const thread = { configurable: { thread_id: 'restart-approval' } }
    const beforeRestart = compile(await freshClient())
    await beforeRestart.invoke({}, thread)
    const preview = (await beforeRestart.getState(thread)).tasks[0].interrupts[0].value as {
      fingerprint: string
    }
    const afterRestart = compile(await freshClient())
    await afterRestart.invoke(
      new Command({ resume: { approved: true, fingerprint: preview.fingerprint } }),
      thread,
    )
    expect(
      container!.services.statuses.list().filter((item) => item.label === '重启后确认'),
    ).toHaveLength(1)
  })

  it('preserves a pending discovery save through v9 checkpoint upgrade and confirms exactly once', async () => {
    config.update({ mcp: { enabled: true, requireWriteConfirmation: true } })
    const { discovery, statuses } = container!.services
    const repo = discovery.repository
    const run = repo.create({ keyword: 'Java', city: '北京', platforms: ['boss'] }, randomUUID())
    repo.observe(
      {
        platform: 'boss',
        externalId: 'pending',
        url: 'https://www.zhipin.com/job_detail/pending.html',
        title: 'Java',
        company: '确认公司',
        city: '北京',
        salary: '10-15K',
        experience: '',
        education: '',
        recruitment: '',
        employment: '',
        jd: '测试 JD',
        detailRead: true,
      },
      run.id,
    )
    const [job] = repo.list({ runId: run.id }).items
    const args = {
      jobId: job.id,
      observationId: job.observationId,
      statusId: statuses.list()[0].id,
      newCompanyName: job.company,
    }
    const save = vi.spyOn(discovery, 'saveSync')
    // Keep the MCP server running against its own isolated business data. Only the
    // interrupted graph's checkpoint store crosses the database version boundary.
    const file = path.join(root, 'pending-v9.db')
    const before = copyV9Database(file)
    const thread = { configurable: { thread_id: randomUUID() } }
    let fingerprint: string
    try {
      const first = approvalGraph(await freshClient(), before, 'save_discovered_job', args)
      await first.invoke({}, thread)
      const approval = (await first.getState(thread)).tasks[0].interrupts[0].value as {
        fingerprint: string
      }
      fingerprint = approval.fingerprint
      expect(save).not.toHaveBeenCalled()
    } finally {
      before.close()
    }
    preparePersistenceUpgrade(file, config.get())
    const after = new Database(file)
    try {
      const resumed = approvalGraph(await freshClient(), after, 'save_discovered_job', args)
      const pending = (await resumed.getState(thread)).tasks[0].interrupts[0].value
      expect(pending).toMatchObject({ fingerprint })
      const output = await resumed.invoke(
        new Command({ resume: { approved: true, fingerprint } }),
        thread,
      )
      expect(save).toHaveBeenCalledOnce()
      expect(repo.saved(job.id)).toEqual(expect.any(Number))
      expect(JSON.parse(output.result!)).toEqual({
        opportunityId: repo.saved(job.id),
        alreadySaved: false,
      })
      expect((await resumed.getState(thread)).tasks).toHaveLength(0)
    } finally {
      after.close()
    }
  })

  it.each([false, true])(
    'reconfirms after a company nature changes while approval is pending (modern=%s)',
    async (modern) => {
      const company = container!.services.companies.create({
        name: 'Concurrent nature',
        companyNature: 'private',
      })
      let prompts = 0
      const client = await connect(modern, 'accept', () => {
        prompts++
        if (prompts === 1)
          container!.services.companies.update(company.id, { companyNature: 'other' })
      })
      await call(client, 'update_company', { id: company.id, input: { isFavorite: true } })
      expect(prompts).toBe(2)
      expect(container!.services.companies.get(company.id)).toMatchObject({
        companyNature: 'other',
        isFavorite: true,
      })
    },
  )

  it('supports legacy confirmation and requests confirmation again for a stale preview', async () => {
    config.update({ mcp: { enabled: true, requireWriteConfirmation: true } })
    const legacyClient = await connect(false, 'accept')
    await call(legacyClient, 'create_status', { input: { label: '旧协议确认' } })
    expect(container!.services.statuses.list().some((item) => item.label === '旧协议确认')).toBe(
      true,
    )

    config.update({ mcp: { enabled: true, requireWriteConfirmation: false } })
    const desktopContainer = createServiceContainer(paths, false)
    secondaryContainers.push(desktopContainer)
    expect(desktopContainer.database.db.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(desktopContainer.database.db.pragma('busy_timeout', { simple: true })).toBe(5000)
    const target = desktopContainer.services.statuses.create({ label: '并发前' })
    config.update({ mcp: { enabled: true, requireWriteConfirmation: true } })
    let prompts = 0
    const staleClient = await connect(true, 'accept', () => {
      prompts += 1
      if (prompts === 1) {
        desktopContainer.services.statuses.update(target.id, { label: '并发修改' })
      }
    })
    await call(staleClient, 'update_status', {
      id: target.id,
      input: { label: '确认后的最终值' },
    })
    expect(prompts).toBe(2)
    expect(desktopContainer.services.statuses.get(target.id).label).toBe('确认后的最终值')
  })

  it('shares committed data bidirectionally with an open desktop database connection', async () => {
    config.update({ mcp: { enabled: true, requireWriteConfirmation: false } })
    const desktopContainer = createServiceContainer(paths, false)
    secondaryContainers.push(desktopContainer)
    const client = await connect()

    const desktopStatus = desktopContainer.services.statuses.create({ label: '桌面创建' })
    const visibleToMcp = (await call(client, 'get_status', { id: desktopStatus.id })).item as {
      label: string
    }
    expect(visibleToMcp.label).toBe('桌面创建')

    const mcpStatus = (await call(client, 'create_status', { input: { label: 'MCP 创建' } }))
      .item as { id: number }
    expect(desktopContainer.services.statuses.get(mcpStatus.id).label).toBe('MCP 创建')

    desktopContainer.services.statuses.update(mcpStatus.id, { label: '桌面随后更新' })
    const updated = (await call(client, 'get_status', { id: mcpStatus.id })).item as {
      label: string
    }
    expect(updated.label).toBe('桌面随后更新')
  })

  it('does not write for cancellation, unsupported confirmation, or invalid resume paths', async () => {
    config.update({ mcp: { enabled: true, requireWriteConfirmation: true } })
    const cancellingClient = await connect(true, 'cancel')
    const cancelled = await cancellingClient.callTool({
      name: 'create_status',
      arguments: { input: { label: '已取消' } },
    })
    expect(cancelled.isError).toBe(true)
    expect(cancelled.structuredContent).toMatchObject({ cancelled: true })
    expect(container!.services.statuses.list().some((item) => item.label === '已取消')).toBe(false)

    const unsupportedClient = await connect(false, 'accept', undefined, false)
    const unsupported = await unsupportedClient.callTool({
      name: 'create_status',
      arguments: { input: { label: '不支持确认' } },
    })
    expect(unsupported.isError).toBe(true)
    expect(unsupported.structuredContent).toMatchObject({
      error: { code: 'CONFIRMATION_UNSUPPORTED' },
    })
    expect(container!.services.statuses.list().some((item) => item.label === '不支持确认')).toBe(
      false,
    )

    config.update({ mcp: { enabled: true, requireWriteConfirmation: false } })
    const invalidPath = path.join(root, 'resume.txt')
    fs.writeFileSync(invalidPath, 'not a supported resume')
    const invalidResume = await unsupportedClient.callTool({
      name: 'import_resume_version',
      arguments: { sourcePath: invalidPath },
    })
    expect(invalidResume.isError).toBe(true)
    expect(container!.services.resumes.list()).toHaveLength(0)
  })
})
