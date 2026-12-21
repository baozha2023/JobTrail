// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NModal } from 'naive-ui'
import { createPinia } from 'pinia'
import DiscoveryLoginDialog from '../src/renderer/components/DiscoveryLoginDialog.vue'
import { i18n } from '../src/renderer/i18n'
import { useAgentStore } from '../src/renderer/stores/agent'
import AgentView from '../src/renderer/views/AgentView.vue'
import type { AgentMessage } from '../src/shared/types'
import {
  needsHumanAction,
  type PlatformStatus,
  type QrLoginState,
  type SearchRun,
  type SourceState,
} from '../src/shared/job-discovery'

let wrapper: VueWrapper | undefined
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  i18n.global.locale.value = 'zh-CN'
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
  i18n.global.locale.value = 'zh-CN'
})
function search(state: SourceState): SearchRun {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    requestId: 'test',
    query: { keyword: 'QA', city: '', platforms: ['boss'] },
    state: state === 'running' ? 'running' : 'partial',
    createdAt: 1,
    updatedAt: 1,
    sources: [
      {
        platform: 'boss',
        state,
        count: 2,
        batches: 1,
        sourcePage: 1,
        rawCount: 2,
        validCount: 2,
        duplicateCount: 0,
        rejectedCount: 0,
        salaryExcluded: { out_of_range: 0, day: 0, hour: 0, foreign: 0, unknown: 0 },
        cursor: null,
        generation: 1,
        remote: { keyword: 'QA', city: '', cityCode: '' },
        message: state,
        cachedAt: null,
      },
    ],
  }
}
function tool(
  name: string,
  args: Record<string, unknown>,
  result: unknown,
  id = 'tool',
): AgentMessage {
  return {
    id,
    role: 'tool',
    toolCallId: id,
    name,
    args: JSON.stringify(args),
    result: JSON.stringify(result),
    status: 'completed',
    attachments: [],
  }
}
const waiting: QrLoginState = {
  platform: 'boss',
  attemptId: '22222222-2222-4222-8222-222222222222',
  method: 'website',
  methods: [{ id: 'website', label: { 'zh-CN': '扫码', 'en-US': 'Scan' } }],
  scanHint: { 'zh-CN': '扫码确认', 'en-US': 'Scan to confirm' },
  state: 'waiting',
  image: 'data:image/png;base64,aGVsbG8=',
  expiresAt: Date.now() + 60000,
  reason: null,
  verification: { available: false, window: 'closed', error: null },
}
async function fixture(state: SourceState = 'challenge', messages?: AgentMessage[]) {
  const run = search(state)
  const account: PlatformStatus = {
    platform: 'boss',
    state: needsHumanAction(state) ? state : 'authenticated',
    checkedAt: 1,
    generation: 1,
    evidence: 'synthetic',
    capabilities: { cities: [], remoteFilters: [], qr: 'website' },
    limitations: [],
  }
  const api = {
    run: vi.fn(async () => run),
    status: vi.fn(async () => [account]),
    verification: vi.fn(
      async (_input: unknown) =>
        null as { runId: string | null; platform: 'boss'; phase: 'open' | 'checking' } | null,
    ),
    qrLogin: vi.fn(async (_input: unknown): Promise<QrLoginState | null> => waiting),
    region: vi.fn(async () => {}),
    detail: vi.fn(),
  }
  const notifyDiscovery = vi.fn().mockResolvedValue(undefined)
  const pinia = createPinia()
  const chat = { id: 'chat', title: '岗位搜索', createdAt: 1, updatedAt: 1 }
  Object.defineProperty(window, 'zhijiApi', {
    configurable: true,
    value: {
      discovery: api,
      data: { onExternalChange: () => () => {} },
      exams: { onChanged: () => () => {} },
      agent: {
        onEvent: () => () => {},
        list: async () => [chat],
        history: async (id: string) => ({
          messages:
            id === chat.id
              ? (messages ?? [tool('get_job_search', { runId: run.id }, { item: run })])
              : [],
          pending: null,
          running: false,
          usage: {
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            contextTokens: null,
            contextEstimated: true,
            contextWindowTokens: 256000,
          },
        }),
        notifyDiscovery,
      },
    },
  })
  wrapper = mount(AgentView, {
    props: {
      mcpEnabled: true,
      multimodal: false,
      resumes: [],
      opportunities: [],
      companies: [],
      industries: [],
      dark: false,
    },
    global: { plugins: [i18n, pinia], stubs: { Teleport: true } },
  })
  await flushPromises()
  return { api, run, account, notifyDiscovery, store: useAgentStore(pinia) }
}
const clickCard = async () => {
  await wrapper!.get('.agent-discovery-card button').trigger('click')
  await flushPromises()
}
const tick = async () => {
  await vi.advanceTimersByTimeAsync(1700)
  await flushPromises()
}

it('keeps a deduplicated recovery card after its tool group and appends new replies below it', async () => {
  const run = search('challenge')
  const f = await fixture('challenge', [
    tool('start_job_search', {}, { item: run }),
    tool('get_job_search', { runId: run.id }, { item: run }, 'later'),
    { id: 'reply', role: 'assistant', text: '请完成验证', attachments: [] },
  ])
  const pane = wrapper!.get('.agent-messages')
  const cardGroup = pane.get('.agent-discovery-recovery').element
  expect(pane.findAll('.agent-discovery-card')).toHaveLength(1)
  expect(cardGroup.previousElementSibling).toBe(pane.get('.agent-tool-group').element)
  expect(cardGroup.nextElementSibling).toBe(pane.get('.agent-message.assistant').element)
  expect(pane.get('.agent-tool-group-toggle').attributes('aria-expanded')).toBe('false')
  expect(pane.find('.agent-tool-row').exists()).toBe(false)

  Object.defineProperty(pane.element, 'scrollHeight', { configurable: true, value: 1000 })
  f.store.session('chat').messages.push(
    {
      id: 'follow-up',
      role: 'user',
      parts: [{ kind: 'text', text: '先告诉我其他平台的结果' }],
      attachments: [],
    },
    tool('get_job_search', { runId: run.id }, { item: run }, 'follow-up-tool'),
    { id: 'follow-up-reply', role: 'assistant', text: '这里是其他平台的结果', attachments: [] },
  )
  await flushPromises()
  expect(pane.findAll('.agent-discovery-card')).toHaveLength(1)
  expect(pane.get('.agent-discovery-recovery').element).toBe(cardGroup)
  expect(pane.element.lastElementChild?.textContent?.trim()).toBe('这里是其他平台的结果')
  expect(pane.element.scrollTop).toBe(1000)

  f.api.verification.mockImplementation(async (input) =>
    (input as { action: string }).action === 'open'
      ? { runId: run.id, platform: 'boss', phase: 'open' }
      : null,
  )
  await clickCard()
  expect(f.api.verification).toHaveBeenCalledWith({
    action: 'open',
    runId: run.id,
    platform: 'boss',
  })
  expect(f.api.qrLogin).not.toHaveBeenCalled()
  await tick()
  expect(f.notifyDiscovery).not.toHaveBeenCalled()
  expect(wrapper!.find('.agent-discovery-card').exists()).toBe(true)
  f.api.run.mockResolvedValue(search('completed'))
  await tick()
  expect(wrapper!.find('.agent-discovery-card').exists()).toBe(false)
  expect(f.notifyDiscovery).toHaveBeenCalledWith(
    'chat',
    { runId: run.id, platform: 'boss' },
    expect.any(String),
  )
  await tick()
  expect(f.notifyDiscovery).toHaveBeenCalledTimes(1)
})

it.each(['login_required', 'session_expired'] as const)(
  'closes QR on official confirmation for %s and passes its attemptId before notifying AI',
  async (state) => {
    const f = await fixture(state)
    await clickCard()
    expect(wrapper!.findComponent(DiscoveryLoginDialog).findComponent(NModal).props('show')).toBe(
      true,
    )
    expect(f.api.qrLogin).toHaveBeenCalledWith({ action: 'start', platform: 'boss' })
    f.api.qrLogin.mockResolvedValue({ ...waiting, state: 'authenticated', image: null })
    f.api.verification.mockImplementation(async (input) =>
      (input as { action: string }).action === 'recheck'
        ? { runId: f.run.id, platform: 'boss', phase: 'checking' }
        : null,
    )
    await tick()
    expect(wrapper!.findComponent(DiscoveryLoginDialog).findComponent(NModal).props('show')).toBe(
      false,
    )
    expect(f.api.verification).toHaveBeenCalledWith({
      action: 'recheck',
      runId: f.run.id,
      platform: 'boss',
      attemptId: waiting.attemptId,
    })
    expect(f.notifyDiscovery).not.toHaveBeenCalled()
    f.api.run.mockResolvedValue(search('completed'))
    await tick()
    expect(f.notifyDiscovery).toHaveBeenCalledTimes(1)
  },
)

it.each(['header', 'footer'] as const)(
  'does not notify AI when QR is cancelled from the %s close button',
  async (button) => {
    const f = await fixture('session_expired')
    await clickCard()
    await wrapper!
      .get('.agent-discovery-login')
      .get(button === 'header' ? '.n-card-header__close' : '.discovery-account-footer button')
      .trigger('click')
    await flushPromises()
    f.api.qrLogin.mockResolvedValue({ ...waiting, state: 'authenticated' })
    await tick()
    expect(f.notifyDiscovery).not.toHaveBeenCalled()
    expect(
      f.api.verification.mock.calls.some(
        ([input]) => (input as { action: string }).action === 'recheck',
      ),
    ).toBe(false)
    expect(wrapper!.find('.agent-discovery-card').exists()).toBe(true)
  },
)

it.each(['verify', 'retry'] as const)(
  'handles official confirmation returned directly by the QR %s action',
  async (action) => {
    const f = await fixture('session_expired')
    await clickCard()
    f.api.qrLogin.mockResolvedValue({ ...waiting, state: 'authenticated', image: null })
    f.api.verification.mockImplementation(async (input) =>
      (input as { action: string }).action === 'recheck'
        ? { runId: f.run.id, platform: 'boss', phase: 'checking' }
        : null,
    )
    wrapper!.findComponent(DiscoveryLoginDialog).vm.$emit('verify', action)
    await flushPromises()
    expect(wrapper!.findComponent(DiscoveryLoginDialog).findComponent(NModal).props('show')).toBe(
      false,
    )
    expect(f.api.verification).toHaveBeenCalledWith({
      action: 'recheck',
      runId: f.run.id,
      platform: 'boss',
      attemptId: waiting.attemptId,
    })
    f.api.run.mockResolvedValue(search('completed'))
    await tick()
    expect(f.notifyDiscovery).toHaveBeenCalledTimes(1)
  },
)

it('detects a later challenge after start returned running, without starting another search', async () => {
  const f = await fixture('running', [
    tool('start_job_search', {}, { item: search('running') }),
    { id: 'reply', role: 'assistant', text: '搜索正在进行', attachments: [] },
  ])
  expect(wrapper!.find('.agent-discovery-card').exists()).toBe(false)
  f.api.run.mockResolvedValue(search('challenge'))
  await tick()
  expect(wrapper!.find('.agent-discovery-card').text()).toContain('需要网站验证')
  expect(wrapper!.get('.agent-discovery-recovery').element.nextElementSibling).toBe(
    wrapper!.get('.agent-message.assistant').element,
  )
  expect(
    f.api.verification.mock.calls.every(
      ([input]) => (input as { action: string }).action === 'get',
    ),
  ).toBe(true)
})

it('ignores late responses after switching chats and releases the owned verification', async () => {
  const f = await fixture()
  f.api.verification.mockImplementation(async (input) =>
    (input as { action: string }).action !== 'close'
      ? { runId: f.run.id, platform: 'boss', phase: 'open' }
      : null,
  )
  await clickCard()
  let resolve!: (run: SearchRun) => void
  f.api.run.mockImplementation(
    () =>
      new Promise<SearchRun>((done) => {
        resolve = done
      }),
  )
  await vi.advanceTimersByTimeAsync(1700)
  await f.store.select('other')
  resolve(search('completed'))
  await flushPromises()
  expect(wrapper!.find('.agent-discovery-card').exists()).toBe(false)
  expect(f.notifyDiscovery).not.toHaveBeenCalled()
  expect(f.api.verification).toHaveBeenCalledWith({ action: 'close' })
})

it('uses the desktop-only account window without notifying the agent for an account challenge', async () => {
  const f = await fixture('challenge', [
    tool(
      'get_job_platform_status',
      { platforms: ['boss'] },
      { items: [{ platform: 'boss', state: 'challenge', action: 'verify' }] },
    ),
  ])
  f.api.verification.mockResolvedValueOnce({ platform: 'boss', runId: null, phase: 'checking' })
  await clickCard()
  expect(f.api.verification).toHaveBeenCalledWith({ action: 'account', platform: 'boss' })
  const card = wrapper!.get('.agent-discovery-card')
  expect(card.text()).toContain('正在检查登录状态')
  expect(card.text()).not.toContain('原搜索')
  expect(f.notifyDiscovery).not.toHaveBeenCalled()
  f.account.state = 'authenticated'
  await tick()
  expect(f.notifyDiscovery).not.toHaveBeenCalled()
  expect(wrapper!.find('.agent-discovery-card').exists()).toBe(false)
})

it('closes account-only QR and leaves old searches from the history list alone', async () => {
  const f = await fixture('session_expired', [
    tool(
      'get_job_platform_status',
      {},
      { items: [{ platform: 'boss', state: 'session_expired', action: 'login' }] },
    ),
    tool(
      'list_job_search_history',
      {},
      { items: [search('session_expired')], total: 1 },
      'history',
    ),
  ])
  await clickCard()
  expect(f.api.qrLogin).toHaveBeenCalledWith({ action: 'start', platform: 'boss' })
  const dialog = wrapper!.get('.discovery-qr-panel')
  expect(dialog.text()).toContain('更新账号状态')
  expect(dialog.text()).not.toContain('原搜索')
  f.api.qrLogin.mockResolvedValue({ ...waiting, state: 'authenticated', image: null })
  f.account.state = 'authenticated'
  await tick()
  expect(wrapper!.findComponent(DiscoveryLoginDialog).findComponent(NModal).props('show')).toBe(
    false,
  )
  expect(wrapper!.find('.agent-discovery-card').exists()).toBe(false)
  expect(f.api.run).not.toHaveBeenCalled()
  expect(f.notifyDiscovery).not.toHaveBeenCalled()
})

it('keeps archived replies readable when the linked task was deleted', async () => {
  const f = await fixture('challenge', [
    tool('start_job_search', {}, { item: search('challenge') }),
    { id: 'reply', role: 'assistant', text: '原任务已返回部分结果', attachments: [] },
  ])
  expect(wrapper!.find('.agent-discovery-card').exists()).toBe(true)
  f.api.run.mockRejectedValue({ code: 'NOT_FOUND' })
  await tick()
  expect(wrapper!.find('.agent-discovery-card').exists()).toBe(false)
  expect(wrapper!.get('.agent-message.assistant').text()).toContain('原任务已返回部分结果')
  expect(f.notifyDiscovery).not.toHaveBeenCalled()
})

it.each(['cancelled', 'interrupted'] as const)(
  'does not resume chat for a search that became %s during verification',
  async (state) => {
    const f = await fixture('challenge')
    await clickCard()
    f.api.run.mockResolvedValue({ ...search('completed'), state })
    await tick()
    expect(f.notifyDiscovery).not.toHaveBeenCalled()
    expect(wrapper!.find('.agent-discovery-card').exists()).toBe(false)
  },
)

it('localizes cards and never checks discovery while MCP is disabled', async () => {
  const f = await fixture()
  i18n.global.locale.value = 'en-US'
  await flushPromises()
  expect(wrapper!.find('.agent-discovery-card').text()).toContain('Website verification required')
  const statusReads = f.api.status.mock.calls.length
  await wrapper!.setProps({ mcpEnabled: false })
  const reads = f.api.run.mock.calls.length
  await tick()
  expect(wrapper!.find('.agent-discovery-card').exists()).toBe(false)
  expect(f.api.run).toHaveBeenCalledTimes(reads)
  expect(f.api.status).toHaveBeenCalledTimes(statusReads)
})

it('recovers a failed detail through its original run and ignores unrelated malformed tools', async () => {
  const f = await fixture('challenge', [
    tool(
      'get_discovered_job',
      { jobId: 'synthetic', runId: search('challenge').id },
      { ok: false, error: { code: 'DISCOVERY_FAILED' } },
    ),
  ])
  expect(wrapper!.find('.agent-discovery-card').exists()).toBe(true)
  expect(f.api.detail).not.toHaveBeenCalled()
  await f.store.select('other')
  f.store.session('other').messages = [tool('read_web_page', {}, { item: search('challenge') })]
  await flushPromises()
  expect(wrapper!.find('.agent-discovery-card').exists()).toBe(false)
})

it.each([{ items: [] }, { items: [{ platform: 'nowcoder', state: 'authenticated' }] }])(
  'limits account recovery to the returned platforms, case %#',
  async ({ items }) => {
    const f = await fixture('session_expired', [tool('get_job_platform_status', {}, { items })])
    expect(wrapper!.find('.agent-discovery-card').exists()).toBe(false)
    expect(f.notifyDiscovery).not.toHaveBeenCalled()
  },
)

it('resolves compact start results by id alone, ignoring job identifiers and unlinked history', async () => {
  const { id } = search('challenge')
  const f = await fixture('challenge', [
    tool('start_job_search', {}, { item: { id } }),
    tool(
      'get_discovered_job',
      { runId: id },
      { item: { id: '99999999-9999-4999-8999-999999999999', platform: 'boss' } },
      'detail',
    ),
  ])
  expect(f.api.run).toHaveBeenCalledWith(id)
  expect(f.api.run).toHaveBeenCalledTimes(1)
  expect(wrapper!.findAll('.agent-discovery-card')).toHaveLength(1)
  expect(f.notifyDiscovery).not.toHaveBeenCalled()
})
