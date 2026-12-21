import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, expect, it, vi } from 'vitest'
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages'
import { END, MessagesValue, START, StateGraph, StateSchema } from '@langchain/langgraph'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { DEFAULT_CONFIG, ConfigService } from '../src/main/config'
import { AgentArchive } from '../src/main/agent/archive'
import { AgentFileStore } from '../src/main/agent/files'
import { AgentService } from '../src/main/agent/service'
import { DiscoveryRepository } from '../src/main/discovery/repository'
import { createServiceContainer } from '../src/main/service-container'
import { responseEvents } from '../scripts/responses-test-fixture.mjs'
import {
  preparePersistenceUpgrade,
  validateDatabaseVersion,
} from '../src/main/persistence-migrations'
import { copyV9Database } from './helpers/database-v9'

const roots: string[] = []
afterEach(() =>
  roots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true })),
)

function v9Fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobtrail-v10-'))
  roots.push(root)
  const file = path.join(root, 'zhiji.db')
  const db = copyV9Database(file)
  try {
    const record = db
      .prepare(
        'SELECT rowid, thread_id, checkpoint_id, checkpoint FROM checkpoints ORDER BY rowid DESC LIMIT 1',
      )
      .get() as { rowid: number; thread_id: string; checkpoint_id: string; checkpoint: Buffer }
    const checkpoint: { channel_values: Record<string, unknown> } = JSON.parse(
      record.checkpoint.toString('utf8'),
    )
    const channels = checkpoint.channel_values
    channels.contextBaseline = {
      key: 'legacy',
      messageHashes: [],
      localTokens: 5,
      inputTokens: 10,
      estimated: false,
    }
    channels.contextDisplay = { key: 'legacy', contextTokens: 10, contextEstimated: false }
    db.prepare('UPDATE checkpoints SET checkpoint = ? WHERE rowid = ?').run(
      Buffer.from(JSON.stringify(checkpoint)),
      record.rowid,
    )
    db.prepare(
      "INSERT INTO writes(thread_id,checkpoint_id,task_id,idx,channel,type,value) VALUES (?,?,'lab',0,'contextDisplay','json',?)",
    ).run(
      record.thread_id,
      record.checkpoint_id,
      Buffer.from(JSON.stringify(channels.contextDisplay)),
    )
    validateDatabaseVersion(db, 9)
    return { file, rowid: record.rowid, checkpoint }
  } finally {
    db.close()
  }
}

it('invalidates only the previous protocol context channels when upgrading a v9 checkpoint', () => {
  const { file, rowid, checkpoint } = v9Fixture()
  const result = preparePersistenceUpgrade(file, DEFAULT_CONFIG)
  const db = new Database(file)
  try {
    validateDatabaseVersion(db, 10)
    expect(result.config).toEqual(DEFAULT_CONFIG)
    const row = db.prepare('SELECT checkpoint FROM checkpoints WHERE rowid = ?').get(rowid) as {
      checkpoint: Buffer
    }
    expect(JSON.parse(row.checkpoint.toString('utf8'))).toEqual({
      ...checkpoint,
      channel_values: { ...checkpoint.channel_values, contextBaseline: null, contextDisplay: null },
    })
    expect(db.prepare("SELECT value FROM writes WHERE task_id = 'lab'").get()).toEqual({
      value: Buffer.from('null'),
    })
    const before = fs.readFileSync(file)
    db.close()
    preparePersistenceUpgrade(file, result.config)
    expect(fs.readFileSync(file)).toEqual(before)
  } finally {
    if (db.open) db.close()
  }
})

it('rolls back the checkpoint and version when a v9 context write cannot be decoded', () => {
  const { file } = v9Fixture()
  const db = new Database(file)
  try {
    db.prepare("UPDATE writes SET type = 'invalid' WHERE task_id = 'lab'").run()
    const checkpoints = () => db.prepare('SELECT checkpoint FROM checkpoints ORDER BY rowid').all()
    const before = checkpoints()
    expect(() => preparePersistenceUpgrade(file, DEFAULT_CONFIG)).toThrow(
      'Invalid v9 checkpoint context write encoding',
    )
    expect(checkpoints()).toEqual(before)
    validateDatabaseVersion(db, 9)
  } finally {
    db.close()
  }
})

it('reopens v9 discovery calls verbatim and continues the associated chat without replaying searches', async () => {
  const { file } = v9Fixture()
  const root = path.dirname(file)
  const paths = {
    root,
    database: file,
    data: root,
    config: path.join(root, 'config.json'),
    resumes: path.join(root, 'resumes'),
    chatUploads: path.join(root, 'chat-uploads'),
  }
  const chat = randomUUID()
  const db = new Database(file)
  const repo = new DiscoveryRepository(db)
  const query = { keyword: 'Java', city: '北京', platforms: ['boss' as const] }
  const { id: runId, sources, requestId } = repo.create(query, randomUUID())
  repo.source(runId, { ...sources[0], state: 'session_expired' })
  repo.state(runId, 'partial')
  const original = JSON.stringify({ item: repo.run(runId) })
  const callId = randomUUID()
  const text = '查询北京 Java 岗位'
  const messages = [
    new HumanMessage({
      id: randomUUID(),
      content: text,
      additional_kwargs: { jobtrailParts: [{ kind: 'text', text }] },
    }),
    new AIMessage({
      id: randomUUID(),
      content: '',
      tool_calls: [
        { id: callId, name: 'start_job_search', args: { requestId, query }, type: 'tool_call' },
      ],
    }),
    new ToolMessage({
      id: randomUUID(),
      tool_call_id: callId,
      name: 'start_job_search',
      content: original,
    }),
    new AIMessage({ id: randomUUID(), content: '请扫码。' }),
  ]
  try {
    db.prepare(
      'INSERT INTO agent_conversations (id,title,created_at,updated_at) VALUES (?,?,?,?)',
    ).run(chat, text, 1, 1)
    const graph = new StateGraph(new StateSchema({ messages: MessagesValue }))
      .addNode('agent', async () => ({ messages: [] }))
      .addEdge(START, 'agent')
      .addEdge('agent', END)
      .compile({ checkpointer: new SqliteSaver(db) })
    await graph.invoke({ messages }, { configurable: { thread_id: chat } })
    new AgentArchive(db, new AgentFileStore(paths, db)).sync(chat, messages)
    validateDatabaseVersion(db, 9)
  } finally {
    db.close()
  }

  preparePersistenceUpgrade(file, DEFAULT_CONFIG)
  const config = new ConfigService(paths)
  config.update({
    ai: { ...config.get().ai, baseUrl: 'http://127.0.0.1:12345/v1', modelId: 'mock' },
    mcp: { enabled: true },
  })
  const c = createServiceContainer(paths, false)
  const connection = vi.fn(() => {
    throw new Error('Archived calls must not execute')
  })
  const agent = new AgentService(paths, c.database.db, config, c.services, connection, () => {})
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () =>
      new Response(responseEvents('v10-after-discovery', { text: '已继续对话。' }), {
        headers: { 'content-type': 'text/event-stream' },
      }),
  )
  try {
    validateDatabaseVersion(c.database.db, 10)
    const before = await agent.history(chat)
    expect(before.messages).toMatchObject([
      { role: 'user' },
      { role: 'tool', toolCallId: callId, result: original },
      { role: 'assistant', text: '请扫码。' },
    ])
    expect(send).not.toHaveBeenCalled()
    const target = { runId, platform: 'boss' }
    await expect(agent.discoveryContinuation(chat, target)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    })
    c.services.discovery.repository.source(runId, { ...sources[0], state: 'completed' })
    c.services.discovery.repository.state(runId, 'completed')
    const parts = await agent.discoveryContinuation(chat, target)
    await agent.send(chat, parts, [])
    const history = await agent.history(chat)
    expect(history.messages.slice(0, before.messages.length)).toEqual(before.messages)
    expect(history.messages.at(-1)).toMatchObject({ role: 'assistant', text: '已继续对话。' })
    expect(send).toHaveBeenCalledOnce()
    expect(connection).not.toHaveBeenCalled()
  } finally {
    send.mockRestore()
    await agent.close()
    c.database.close()
  }
})
