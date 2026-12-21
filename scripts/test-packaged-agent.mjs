import {
  functionCall,
  responseEvents,
  responseStream,
  inputText,
} from './responses-test-fixture.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { _electron as electron } from 'playwright'
import {
  createTextPdf,
  skipToursForTest,
  linkPackagedProgram,
  waitFor,
} from './packaged-test-helpers.mjs'

const project = path.resolve(import.meta.dirname, '..')
const source = path.join(project, 'dist', 'win-unpacked')
const version = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8')).version
const staging = fs.mkdtempSync(path.join(project, 'dist', '.agent-smoke-'))
const runtime = path.join(staging, 'JobTrail', '.runtime', 'current')
const fixturePdf = path.join(staging, 'stress-resume.pdf')
const networkReport = path.join(staging, 'agent-network.jsonl')
// Cold Windows startup includes native modules, prompt tokenization and child MCP startup.
const WORKER_START_TIMEOUT = 90_000
let application
let server
let releaseInitialStreams
const initialStreamGate = new Promise((resolve) => {
  releaseInitialStreams = resolve
})

try {
  assert.ok(fs.existsSync(path.join(source, 'zhiji.exe')), 'Run pnpm package:win first')
  fs.writeFileSync(fixturePdf, createTextPdf(10_000))
  linkPackagedProgram(source, runtime)
  fs.copyFileSync(
    path.join(project, 'native', 'bootstrap', 'target', 'debug', 'launcher.exe'),
    path.join(staging, 'JobTrail', 'JobTrail.exe'),
  )
  let resumeId = 0
  const started = new Set()
  const mcpSucceeded = new Set()
  let parseTriggered = false
  let parseTriggeredAt = 0
  let parseCompletedAt = 0
  let parsedDocument = false
  let documentTextVerified = false
  server = http.createServer(async (request, response) => {
    let body = ''
    for await (const bytes of request) body += bytes.toString()
    const data = JSON.parse(body)
    if (request.url === '/v1/responses/input_tokens') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          object: 'response.input_tokens',
          input_tokens: Math.ceil(body.length / 4),
        }),
      )
      return
    }
    assert.equal(request.url, '/v1/responses')
    assert.equal(data.store, false)
    const messages = data.input
    const userText = messages
      .filter((item) => item.role === 'user')
      .map(inputText)
      .join(' ')
    const results = messages.filter((item) => item.type === 'function_call_output')
    if (inputText(messages[0]).includes('请准确压缩求职对话')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(responseEvents('resp_compact_package', { text: '问答已完成。' }))
      return
    }
    if (userText.includes('responses-followup')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(responseEvents('resp_restart_followup', { text: 'Follow-up confirmed.' }))
      return
    }
    if (userText.includes('responses-restart')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (!results.length) {
        response.end(
          responseEvents('resp_restart_pending', {
            items: [
              {
                type: 'reasoning',
                id: 'rs_restart',
                summary: [],
                encrypted_content: 'opaque-package-restart',
              },
              functionCall('call_restart', 'ask_user', {
                questions: [{ question: 'Which city?' }],
              }),
            ],
          }),
        )
      } else {
        assert.equal(results.at(-1).call_id, 'call_restart')
        assert.ok(results.at(-1).output.includes('Shanghai'))
        assert.ok(
          messages.some(
            (item) =>
              item.type === 'reasoning' && item.encrypted_content === 'opaque-package-restart',
          ),
        )
        response.end(responseEvents('resp_restart_completed', { text: 'Restart confirmed.' }))
      }
      return
    }
    const label =
      ['A', 'B', 'C', 'D', 'E', 'F', 'G'].find((name) => userText.includes(`stress-${name}`)) ??
      'unknown'
    const hasToolResult = results.length > 0
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (!hasToolResult) {
      if (label === 'A') {
        parseTriggered = true
        parseTriggeredAt = performance.now()
      }
      const toolName = label === 'A' ? 'read_resume' : 'list_statuses'
      response.end(
        responseEvents(`resp_read_${label}`, {
          items: [
            functionCall(`tool-stress-${label}`, toolName, label === 'A' ? { resumeId } : {}),
          ],
        }),
      )
      return
    }
    if (label === 'A' && hasToolResult) {
      parsedDocument = true
      parseCompletedAt = performance.now()
      const documentText = results.map((item) => item.output).join(' ')
      documentTextVerified =
        documentText.includes('Resume page 1') && documentText.includes('Resume page 10000')
    }
    if (label !== 'A' && hasToolResult) {
      const toolResults = results.map((item) => {
        try {
          return JSON.parse(item.output)
        } catch {
          return null
        }
      })
      if (toolResults.some((result) => Array.isArray(result?.items))) mcpSucceeded.add(label)
    }
    started.add(label)
    const count = ['A', 'B', 'C'].includes(label) ? 80 : 28
    const stream = responseStream(`resp_slow_${label}`)
    response.write(stream.start())
    for (let index = 0; index < count; index++) {
      if (response.destroyed) return
      response.write(stream.text(`${label}${index} `))
      // Keep the initial workers active until queue and reload assertions finish.
      if (index === 0 && ['A', 'B', 'C'].includes(label)) await initialStreamGate
      await new Promise((resolve) => setTimeout(resolve, 130))
    }
    if (response.destroyed) return
    response.end(stream.finish())
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const env = { ...process.env, APPDATA: staging, LOCALAPPDATA: staging }
  delete env.ELECTRON_RUN_AS_NODE
  application = await electron.launch({
    executablePath: path.join(runtime, 'zhiji.exe'),
    args: [`--user-data-dir=${path.join(staging, 'chromium')}`],
    env,
  })
  let appDiagnostics = ''
  let appDiagnosticsHead = ''
  application.process().stderr?.on('data', (chunk) => {
    appDiagnostics = `${appDiagnostics}${chunk}`.slice(-8000)
    appDiagnosticsHead = `${appDiagnosticsHead}${chunk}`.slice(0, 4000)
  })
  let page = await application.firstWindow()
  page.setDefaultTimeout(15_000)
  await page.locator('.sidebar').waitFor()
  await skipToursForTest(page)
  await application.evaluate(
    ({ utilityProcess }, { bootstrap, report }) => {
      const fork = utilityProcess.fork
      utilityProcess.fork = (modulePath, args, options) => {
        if (!modulePath.endsWith('agent-worker.js')) return fork(modulePath, args, options)
        return fork(bootstrap, [modulePath, ...(args ?? [])], {
          ...options,
          env: { ...process.env, ...options?.env, JOBTRAIL_TEST_NETWORK_REPORT: report },
        })
      }
    },
    {
      bootstrap: path.join(project, 'scripts', 'agent-offline-test-bootstrap.cjs'),
      report: networkReport,
    },
  )
  assert.equal(await page.evaluate(() => window.velopackApi.getVersion()), version)
  await application.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  }, fixturePdf)
  resumeId = await page.evaluate(async (baseUrl) => {
    const api = window.zhijiApi
    const config = await api.config.get()
    await api.config.update({
      ai: { ...config.ai, baseUrl, modelId: 'mock', apiKey: '', multimodal: false },
      mcp: { ...config.mcp, enabled: true },
    })
    return (await api.resumes.import()).id
  }, `http://127.0.0.1:${address.port}/v1`)
  const conversationIds = await page.evaluate(async () => {
    const ids = []
    for (let index = 0; index < 4; index++) ids.push((await window.zhijiApi.agent.create()).id)
    return ids
  })
  fs.writeFileSync(path.join(staging, 'JobTrail', '.jobtrail-root'), 'jobtrail-root-v1\n')
  fs.writeFileSync(
    path.join(runtime, 'sq.version'),
    `<package><version>${version}</version></package>`,
  )
  await page.reload()
  await page.locator('.sidebar').getByText('智能体', { exact: true }).click()
  await page.locator('.agent-history-row').first().waitFor()
  await page.evaluate(() => {
    window.__agentSmokeEvents = []
    window.zhijiApi.agent.onEvent((event) => window.__agentSmokeEvents.push(event))
  })

  const sendChat = (index) =>
    page.evaluate(
      ({ id, label }) =>
        window.zhijiApi.agent.send(
          id,
          [{ kind: 'text', text: `stress-${label}` }],
          [],
          crypto.randomUUID(),
        ),
      { id: conversationIds[index], label: 'ABCD'[index] },
    )
  const [receiptB, receiptC] = await Promise.all([sendChat(1), sendChat(2)])
  const receipts = [undefined, receiptB, receiptC]
  try {
    await waitFor(
      () => started.has('B') && started.has('C'),
      'two concurrent initial model requests',
      WORKER_START_TIMEOUT,
    )
  } catch (error) {
    console.error('Started model streams:', [...started])
    console.error('Receipts:', [receiptB, receiptC])
    console.error('Jobs:', await page.evaluate(() => window.zhijiApi.agent.list()))
    console.error('Events:', await page.evaluate(() => window.__agentSmokeEvents))
    console.error('App diagnostics:', appDiagnostics.slice(-1800))
    throw error
  }
  receipts[0] = await sendChat(0)
  receipts[3] = await sendChat(3)
  assert.equal(receipts.length, 4)
  try {
    await waitFor(async () => {
      const jobs = await page.evaluate(() => window.zhijiApi.agent.list())
      return (
        jobs.filter((job) => job.activity === 'running').length === 3 &&
        jobs.filter((job) => job.activity === 'queued').length === 1
      )
    }, 'three running jobs and one queued job')
  } catch (error) {
    console.error('App diagnostics head:', appDiagnosticsHead)
    console.error('App diagnostics tail:', appDiagnostics.slice(-1800))
    console.error('Receipts:', receipts)
    console.error('Jobs:', await page.evaluate(() => window.zhijiApi.agent.list()))
    console.error('Events:', await page.evaluate(() => window.__agentSmokeEvents))
    throw error
  }
  await waitFor(() => parseTriggered, 'document parsing to start')
  assert.equal(started.has('D'), false)

  const switchStarted = performance.now()
  const responseTimes = []
  for (let index = 0; index < 20; index++) {
    const name = index % 2 ? '智能体' : '求职记录'
    const start = performance.now()
    await page.locator('.sidebar').getByText(name, { exact: true }).click()
    if (name === '智能体') await page.locator('.agent-history-row').first().waitFor()
    else await page.locator('.page-header').waitFor()
    responseTimes.push(performance.now() - start)
  }
  responseTimes.sort((a, b) => a - b)
  if (parseCompletedAt && parseCompletedAt < switchStarted)
    console.error('PDF worker diagnostics:', appDiagnostics.slice(-3000))
  assert.ok(
    !parseCompletedAt || parseCompletedAt >= switchStarted,
    `PDF parsing ended before the page stress run (trigger ${parseTriggeredAt.toFixed(0)}, complete ${parseCompletedAt.toFixed(0)}, switch ${switchStarted.toFixed(0)})`,
  )
  const p95 = responseTimes[Math.ceil(responseTimes.length * 0.95) - 1]
  assert.ok(p95 < 500, `Page switching p95 was ${p95.toFixed(1)} ms`)
  const slowestPageSwitch = Math.max(...responseTimes)
  assert.ok(
    slowestPageSwitch < 1000,
    `A page switch took ${slowestPageSwitch.toFixed(1)} ms under PDF parsing load`,
  )

  await page.locator('.agent-history-row .agent-queue-label').getByText('排队中').waitFor()
  await page.evaluate((id) => window.zhijiApi.agent.cancel(id), conversationIds[1])
  await waitFor(async () => {
    const jobs = await page.evaluate(() => window.zhijiApi.agent.list())
    return jobs.find((job) => job.id === conversationIds[3])?.activity === 'running'
  }, 'queued job to start after cancellation')
  const running = await page.evaluate(() => window.zhijiApi.agent.list())
  assert.equal(running.find((job) => job.id === conversationIds[0]).activity, 'running')
  assert.equal(running.find((job) => job.id === conversationIds[2]).activity, 'running')

  await waitFor(() => started.has('A'), 'PDF parse to complete and A stream to start', 30_000)
  await page.reload()
  await page.locator('.sidebar').getByText('智能体', { exact: true }).click()
  const restored = await page.evaluate(
    (id) => window.zhijiApi.agent.history(id),
    conversationIds[0],
  )
  assert.equal(restored.job?.status, 'running')
  assert.ok(
    restored.job?.liveText || restored.messages.length,
    'Running output survived renderer reload',
  )
  for (const label of ['A', 'B', 'C', 'A']) {
    await page
      .locator('.agent-history-row')
      .filter({ hasText: `stress-${label}` })
      .click()
    await waitFor(
      async () =>
        (await page.locator('.agent-message.assistant').allTextContents()).some((text) =>
          text.includes(`${label}0`),
        ),
      `${label} streamed output in the selected chat`,
    )
  }

  releaseInitialStreams()
  await waitFor(
    async () => {
      const jobs = await page.evaluate(() => window.zhijiApi.agent.list())
      return jobs.every((job) => job.activity === 'idle')
    },
    'all background jobs to finish',
    30_000,
  )
  assert.equal(parsedDocument, true, 'The worker parsed the PDF and resumed the model call')
  assert.equal(documentTextVerified, true, 'PDF text extraction did not read every page')
  assert.ok(
    mcpSucceeded.has('B') && mcpSucceeded.has('C'),
    'Concurrent MCP tools did not both complete',
  )
  const backupChats = await page.evaluate(async () => {
    const ids = []
    for (const label of ['E', 'F']) {
      const id = (await window.zhijiApi.agent.create()).id
      ids.push(id)
      await window.zhijiApi.agent.send(
        id,
        [{ kind: 'text', text: `stress-${label}` }],
        [],
        crypto.randomUUID(),
      )
    }
    return ids
  })
  await waitFor(
    () => started.has('E') && started.has('F'),
    'background jobs before backup',
    WORKER_START_TIMEOUT,
  )
  const backupFile = path.join(staging, 'agent-stress.jobtrail-backup')
  await application.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file })
  }, backupFile)
  assert.equal(await page.evaluate(() => window.zhijiApi.backup.export()), 'exported')
  assert.ok(fs.statSync(backupFile).size > 0)
  const afterBackup = await page.evaluate(() => window.zhijiApi.agent.list())
  assert.ok(
    backupChats.every((id) => afterBackup.find((job) => job.id === id)?.activity === 'idle'),
  )
  const pendingChat = await page.evaluate(async () => {
    const api = window.zhijiApi.agent
    const id = (await api.create()).id
    await api.send(id, [{ kind: 'text', text: 'responses-restart' }], [], crypto.randomUUID())
    return id
  })
  await waitFor(
    () =>
      page.evaluate(
        async (id) => (await window.zhijiApi.agent.history(id)).pending?.kind === 'question',
        pendingChat,
      ),
    'Responses tool pending before application exit',
    WORKER_START_TIMEOUT,
  )
  await page.evaluate(async () => {
    const id = (await window.zhijiApi.agent.create()).id
    await window.zhijiApi.agent.send(
      id,
      [{ kind: 'text', text: 'stress-G' }],
      [],
      crypto.randomUUID(),
    )
  })
  await waitFor(
    () => started.has('G'),
    'background job before application exit',
    WORKER_START_TIMEOUT,
  )
  const exitStarted = performance.now()
  await application.close()
  application = undefined
  assert.ok(performance.now() - exitStarted < 15_000, 'Application exit did not drain the agent')
  const networkEvents = fs
    .readFileSync(networkReport, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.ok(
    new Set(networkEvents.filter((event) => event.kind === 'ready').map((event) => event.pid))
      .size >= 3,
    'All three agent workers must run with the external-fetch guard',
  )
  assert.deepEqual(
    networkEvents.filter((event) => event.kind === 'blocked'),
    [],
    'Packaged agent must not fetch external tokenizer data',
  )
  application = await electron.launch({
    executablePath: path.join(runtime, 'zhiji.exe'),
    args: [`--user-data-dir=${path.join(staging, 'chromium')}`],
    env,
  })
  page = await application.firstWindow()
  assert.equal(
    await page.evaluate(
      async (id) => (await window.zhijiApi.agent.history(id)).pending?.kind,
      pendingChat,
    ),
    'question',
  )
  await page.evaluate(
    (id) => window.zhijiApi.agent.resume(id, ['Shanghai'], crypto.randomUUID()),
    pendingChat,
  )
  await waitFor(
    () =>
      page.evaluate(
        async (id) =>
          (await window.zhijiApi.agent.history(id)).messages.some(
            (item) => item.role === 'assistant' && item.text === 'Restart confirmed.',
          ),
        pendingChat,
      ),
    'resumed Responses tool after application restart',
    WORKER_START_TIMEOUT,
  )
  await page.evaluate(
    (id) =>
      window.zhijiApi.agent.send(
        id,
        [{ kind: 'text', text: 'responses-followup' }],
        [],
        crypto.randomUUID(),
      ),
    pendingChat,
  )
  await waitFor(
    () =>
      page.evaluate(
        async (id) =>
          (await window.zhijiApi.agent.history(id)).messages.some(
            (item) => item.role === 'assistant' && item.text === 'Follow-up confirmed.',
          ),
        pendingChat,
      ),
    'second completed Responses turn',
    WORKER_START_TIMEOUT,
  )
  await page.evaluate((id) => window.zhijiApi.agent.compact(id, crypto.randomUUID()), pendingChat)
  await waitFor(
    () =>
      page.evaluate(
        async (id) =>
          (await window.zhijiApi.agent.history(id)).messages.some(
            (item) => item.role === 'compact' && item.status === 'completed',
          ),
        pendingChat,
      ),
    'completed Responses compaction',
    WORKER_START_TIMEOUT,
  )
  console.log(
    `Packaged agent passed: Responses tools, restart and compaction, local tokenizer, FIFO queue, concurrent MCP, PDF parse, reload, backup pause, exit, page p95 ${p95.toFixed(1)} ms`,
  )
} catch (error) {
  if (fs.existsSync(networkReport)) console.error(fs.readFileSync(networkReport, 'utf8'))
  const logs = path.join(staging, 'JobTrail', 'logs')
  if (fs.existsSync(logs))
    for (const name of fs.readdirSync(logs))
      if (name.endsWith('.jsonl'))
        console.error(name, fs.readFileSync(path.join(logs, name), 'utf8').slice(-4000))
  throw error
} finally {
  releaseInitialStreams()
  if (application) await application.close()
  if (server) await new Promise((resolve) => server.close(resolve))
  fs.rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
