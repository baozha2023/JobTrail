// @vitest-environment jsdom
import { createPinia } from 'pinia'
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import WorkspaceView from '../src/renderer/views/WorkspaceView.vue'
import JobDiscoveryView from '../src/renderer/views/JobDiscoveryView.vue'
import OpportunitiesView from '../src/renderer/views/OpportunitiesView.vue'
import CompaniesView from '../src/renderer/views/CompaniesView.vue'
import Sidebar from '../src/renderer/layout/Sidebar.vue'
import { useAgentStore } from '../src/renderer/stores/agent'
import { useOpportunitiesStore } from '../src/renderer/stores/opportunities'
import { useSettingsStore } from '../src/renderer/stores/settings'
import { CONFIG_V2_DEFAULTS } from '../src/main/persistence/config-v2'
import { i18n } from '../src/renderer/i18n'
import type { Opportunity } from '../src/shared/types'

const { showError, showSuccess, showWarning } = vi.hoisted(() => ({
  showError: vi.fn(),
  showSuccess: vi.fn(),
  showWarning: vi.fn(),
}))
vi.mock('naive-ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('naive-ui')>()),
  createDiscreteApi: () => ({
    message: { error: showError, success: showSuccess, warning: showWarning },
  }),
}))

let wrapper: VueWrapper | undefined
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  showError.mockClear()
  showSuccess.mockClear()
  showWarning.mockClear()
})

async function fixture() {
  const api = {
    config: { get: vi.fn().mockResolvedValue(null) },
    statuses: { list: vi.fn().mockResolvedValue([]) },
    industries: { list: vi.fn().mockResolvedValue([]) },
    resumes: { list: vi.fn().mockResolvedValue([]) },
    companies: {
      listNatures: vi.fn().mockResolvedValue([]),
      list: vi.fn().mockResolvedValue([]),
      search: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    },
    opportunities: {
      list: vi.fn().mockResolvedValue([]),
      search: vi.fn().mockResolvedValue({ items: [], total: 30 }),
    },
    calendar: { list: vi.fn().mockResolvedValue([]), onReminderClick: vi.fn() },
    data: { onExternalChange: vi.fn() },
    companyCatalog: { getStatus: vi.fn().mockResolvedValue(null), onProgress: vi.fn() },
    system: { isDevelopment: vi.fn().mockResolvedValue(false) },
    mcp: { getConnectionInfo: vi.fn().mockResolvedValue(null) },
  }
  vi.stubGlobal('zhijiApi', api)
  vi.stubGlobal('velopackApi', { getVersion: vi.fn().mockResolvedValue('2.1.0') })
  vi.stubGlobal('diagnosticsApi', { report: vi.fn().mockResolvedValue(undefined) })
  const pinia = createPinia()
  vi.spyOn(useAgentStore(pinia), 'start').mockResolvedValue(undefined)
  wrapper = shallowMount(WorkspaceView, {
    global: { plugins: [pinia, i18n], renderStubDefaultSlot: true },
  })
  await flushPromises()
  expect(showError).not.toHaveBeenCalled()
  expect(showSuccess).not.toHaveBeenCalled()
  return { api, store: useOpportunitiesStore(pinia), settings: useSettingsStore(pinia) }
}

it('wires company checkboxes and refreshes active read filters as time and validity change', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  const { api, settings } = await fixture()
  const sidebar = wrapper!.findComponent(Sidebar)
  sidebar.vm.$emit('update:value', 'companies')
  await flushPromises()
  const view = wrapper!.findComponent(CompaniesView)
  expect(view.props()).toMatchObject({ onlyRead: false, onlyFavorite: false })
  view.vm.$emit('update:onlyRead', true)
  view.vm.$emit('update:onlyFavorite', true)
  await flushPromises()
  expect(view.props()).toMatchObject({ onlyRead: true, onlyFavorite: true })
  expect(api.companies.search).toHaveBeenLastCalledWith(
    expect.objectContaining({ onlyRead: true, onlyFavorite: true }),
  )

  api.companies.search.mockClear()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api.companies.search).toHaveBeenCalledOnce()
  sidebar.vm.$emit('update:value', 'settings')
  await flushPromises()
  api.companies.search.mockClear()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api.companies.search).not.toHaveBeenCalled()

  settings.config = {
    ...structuredClone(CONFIG_V2_DEFAULTS),
    companyReadValidityMonths: 1,
    onboarding: {
      app: { status: 'completed', stepId: null },
      discovery: { status: 'completed', stepId: null },
    },
  }
  await flushPromises()
  expect(api.companies.search).not.toHaveBeenCalled()
  sidebar.vm.$emit('update:value', 'companies')
  await flushPromises()
  expect(api.companies.search).toHaveBeenCalledOnce()
  api.companies.search.mockClear()
  settings.config.companyReadValidityMonths = 2
  await flushPromises()
  expect(api.companies.search).toHaveBeenCalledOnce()

  wrapper!.findComponent(CompaniesView).vm.$emit('update:onlyRead', false)
  await flushPromises()
  expect(api.companies.search).toHaveBeenLastCalledWith(
    expect.not.objectContaining({ onlyRead: true }),
  )
  api.companies.search.mockClear()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api.companies.search).not.toHaveBeenCalled()
  expect(showError).not.toHaveBeenCalled()
})

it('shows a deleted discovery record warning through the shared message API', async () => {
  await fixture()
  wrapper!.findComponent(JobDiscoveryView).vm.$emit('warning', '这条求职记录已被删除')
  await flushPromises()
  expect(showWarning).toHaveBeenCalledExactlyOnceWith('这条求职记录已被删除')
  expect(showError).not.toHaveBeenCalled()
  expect(showSuccess).not.toHaveBeenCalled()
})

it('uses the shared company refresh and messages for quick creation in discovery', async () => {
  const { api } = await fixture()
  const discovery = wrapper!.findComponent(JobDiscoveryView)
  discovery.vm.$emit('error', { code: 'COMPANY_EXISTS' })
  expect(showError).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(i18n.global.t('error.COMPANY_EXISTS')),
  )
  const added = i18n.global.t('feedback.addSuccess')
  discovery.vm.$emit('success', added)
  expect(showSuccess).toHaveBeenCalledExactlyOnceWith(added)
  api.companies.list.mockClear()
  api.companies.search.mockClear()
  const { loadCompanies, loadManagedCompanies } = discovery.props() as {
    loadCompanies: () => Promise<void>
    loadManagedCompanies: () => Promise<void>
  }
  await Promise.all([loadCompanies(), loadManagedCompanies()])
  expect(api.companies.list).toHaveBeenCalledOnce()
  expect(api.companies.search).toHaveBeenCalledOnce()
})

it('refreshes the records and linked options after discovery saves, retaining filters and pagination', async () => {
  const { api, store } = await fixture()
  const view = wrapper!.findComponent(OpportunitiesView)
  view.vm.$emit('update:search', 'Java')
  view.vm.$emit('update:selected-status-id', 2)
  view.vm.$emit('update:selected-company-id', 7)
  await flushPromises()
  const pagination = view.props('pagination') as { onUpdatePage: (page: number) => void }
  pagination.onUpdatePage(2)
  await flushPromises()
  wrapper!.findComponent(Sidebar).vm.$emit('update:value', 'discovery')
  await flushPromises()

  const saved: Opportunity = {
    id: 31,
    companyId: 7,
    companyName: '测试公司',
    title: 'Java 工程师',
    statusId: 2,
    statusLabel: '待投递',
    department: null,
    location: null,
    source: 'boss',
    jobUrl: null,
    description: null,
    resumeVersionId: null,
    resumeVersionName: null,
    discoveredAt: 1,
    appliedAt: null,
    deadlineAt: null,
    notes: null,
    createdAt: 1,
    updatedAt: 1,
  }
  api.opportunities.search.mockClear().mockResolvedValue({ items: [saved], total: 31 })
  api.opportunities.list.mockClear().mockResolvedValue([saved])
  api.companies.list.mockClear()
  wrapper!.findComponent(JobDiscoveryView).vm.$emit('saved')
  expect(showSuccess).toHaveBeenCalledExactlyOnceWith('已加入求职记录')
  await flushPromises()

  expect(api.opportunities.search).toHaveBeenCalledExactlyOnceWith({
    page: 2,
    pageSize: 10,
    search: 'Java',
    statusId: 2,
    companyId: 7,
  })
  expect(api.opportunities.list).toHaveBeenCalledOnce()
  expect(api.companies.list).toHaveBeenCalledOnce()
  expect(store.allItems).toEqual([saved])
  wrapper!.findComponent(Sidebar).vm.$emit('update:value', 'opportunities')
  await flushPromises()
  expect(wrapper!.findComponent(OpportunitiesView).props('data')).toEqual([saved])
  expect(wrapper!.findComponent(OpportunitiesView).props('pagination')).toMatchObject({
    page: 2,
    itemCount: 31,
  })
})

it('still refreshes records when a related refresh fails and reports the error', async () => {
  const { api } = await fixture()
  api.companies.list.mockRejectedValueOnce(new Error('Company refresh failed'))
  api.opportunities.search.mockClear().mockResolvedValue({ items: [], total: 31 })
  wrapper!.findComponent(JobDiscoveryView).vm.$emit('saved')
  await flushPromises()
  expect(api.opportunities.search).toHaveBeenCalledOnce()
  expect(wrapper!.findComponent(OpportunitiesView).props('pagination')).toMatchObject({
    itemCount: 31,
  })
  expect(showError).toHaveBeenCalledOnce()
  expect(showSuccess).toHaveBeenCalledExactlyOnceWith('已加入求职记录')
})
