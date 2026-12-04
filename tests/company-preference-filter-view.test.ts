// @vitest-environment jsdom

import fs from 'node:fs'
import { compile, computed, defineComponent, ref } from 'vue'
import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { NCheckbox } from 'naive-ui'
import { afterEach, expect, it, vi } from 'vitest'
import type { Company, CompanyQuery, PageResult } from '../src/shared/types'
import CompaniesView from '../src/renderer/views/CompaniesView.vue'
import { useManagementWorkspace } from '../src/renderer/composables/useManagementWorkspace'
import { i18n } from '../src/renderer/i18n'

afterEach(() => {
  vi.unstubAllGlobals()
  i18n.global.locale.value = 'zh-CN'
})

const source = fs.readFileSync('src/renderer/views/WorkspaceView.vue', 'utf8')
const companyView = source.match(/<CompaniesView\b[\s\S]*?\/>/)?.[0]
if (!companyView) throw new Error('Actual company management view not found')

it('queries with real read and favorite checkboxes, resets paging and preserves the latest selection', async () => {
  const row: Company = {
    id: 1,
    name: '测试公司',
    companyNature: 'private',
    industryIds: [],
    industryName: null,
    locations: [],
    careerUrl: null,
    lastReadAt: null,
    aliases: [],
    isBuiltin: false,
    isFavorite: false,
    createdAt: 1,
    updatedAt: 1,
  }
  const search = vi.fn(
    async (query: CompanyQuery): Promise<PageResult<Company>> => ({
      ...query,
      items: [row],
      total: 31,
    }),
  )
  vi.stubGlobal('zhijiApi', {
    companies: {
      search,
      searchLocations: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    },
  })
  const showError = vi.fn()
  let workspace!: ReturnType<typeof useManagementWorkspace>
  const Harness = defineComponent({
    components: { CompaniesView },
    setup() {
      workspace = useManagementWorkspace({
        statuses: ref([]),
        industries: ref([]),
        resumes: ref([]),
        loadCompanies: async () => {},
        loadOpportunities: async () => {},
        loadAllOpportunities: async () => {},
        loadCalendar: async () => {},
        showError,
        notifySuccess: () => {},
        notifyError: () => {},
      })
      return {
        ...workspace,
        activeView: 'companies',
        companyColumns: [{ title: 'Company', key: 'name' }],
        companyPagination: computed(() => ({
          page: workspace.managedCompanyPage.value,
          pageSize: workspace.managedCompanyPageSize.value,
          itemCount: workspace.managedCompanyTotal.value,
        })),
        companyNatureOptions: [],
        industryOptions: [],
        companyLocationOptionsRevision: 0,
      }
    },
    render: compile(companyView),
  })
  const wrapper = mount(Harness, {
    global: { plugins: [createPinia(), i18n] },
    attachTo: document.body,
  })
  try {
    const read = wrapper.find('.company-read-filter')
    const favorite = wrapper.find('.company-favorite-filter')
    expect(wrapper.findAllComponents(NCheckbox)).toHaveLength(2)
    expect(read.attributes('aria-checked')).toBe('false')
    expect(favorite.attributes('aria-checked')).toBe('false')
    expect(read.text()).toBe('已读')
    expect(favorite.text()).toBe('已收藏')
    i18n.global.locale.value = 'en-US'
    await flushPromises()
    expect(read.text()).toBe('Read')
    expect(favorite.text()).toBe('Favorited')

    await workspace.loadManagedCompanies()
    expect(search.mock.lastCall?.[0]).not.toHaveProperty('onlyRead')
    expect(search.mock.lastCall?.[0]).not.toHaveProperty('onlyFavorite')
    workspace.companyManagementSearch.value = '测试'
    workspace.selectedCompanyNatures.value = ['private']
    workspace.selectedCompanyLocations.value = ['上海']
    await flushPromises()
    workspace.setManagedCompanyPage(3)
    await flushPromises()
    expect(workspace.managedCompanyPage.value).toBe(3)

    let resolveStale!: (value: PageResult<Company>) => void
    search.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStale = resolve
        }),
    )
    await read.trigger('click')
    await flushPromises()
    expect(workspace.companyOnlyRead.value).toBe(true)
    expect(workspace.managedCompanyPage.value).toBe(1)
    expect(workspace.managedCompaniesLoading.value).toBe(true)
    expect(search).toHaveBeenLastCalledWith(
      expect.objectContaining({
        page: 1,
        keyword: '测试',
        companyNatures: ['private'],
        locations: ['上海'],
        onlyRead: true,
      }),
    )
    await favorite.trigger('click')
    await flushPromises()
    expect(search).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1, onlyRead: true, onlyFavorite: true }),
    )
    resolveStale({ page: 1, pageSize: 10, items: [], total: 0 })
    await flushPromises()
    expect(workspace.managedCompanies.value).toEqual([row])
    expect(workspace.managedCompanyTotal.value).toBe(31)
    expect(workspace.companyOnlyRead.value).toBe(true)
    expect(workspace.companyOnlyFavorite.value).toBe(true)

    const failure = new Error('Company query failed')
    search.mockRejectedValueOnce(failure)
    workspace.setManagedCompanyPage(3)
    await flushPromises()
    expect(showError).toHaveBeenLastCalledWith(failure)
    expect(read.attributes('aria-checked')).toBe('true')
    expect(favorite.attributes('aria-checked')).toBe('true')
    expect(workspace.managedCompanies.value).toEqual([row])
    expect(workspace.managedCompaniesLoading.value).toBe(false)
    await read.trigger('click')
    await flushPromises()
    expect(workspace.managedCompanyPage.value).toBe(1)
    expect(search).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1, onlyFavorite: true }),
    )
    expect(search.mock.lastCall?.[0]).not.toHaveProperty('onlyRead')
    expect(workspace.companyOnlyFavorite.value).toBe(true)
    expect(workspace.managedCompanies.value).toEqual([row])
    expect(workspace.managedCompaniesLoading.value).toBe(false)

    workspace.setManagedCompanyPage(3)
    await flushPromises()
    await favorite.trigger('click')
    await flushPromises()
    expect(workspace.managedCompanyPage.value).toBe(1)
    expect(search.mock.lastCall?.[0]).not.toHaveProperty('onlyRead')
    expect(search.mock.lastCall?.[0]).not.toHaveProperty('onlyFavorite')
    expect(read.attributes('aria-checked')).toBe('false')
    expect(favorite.attributes('aria-checked')).toBe('false')
  } finally {
    wrapper.unmount()
  }
})
