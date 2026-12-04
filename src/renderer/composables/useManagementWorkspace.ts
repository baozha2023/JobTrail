import { ref, toRaw, watch, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  Company,
  CompanyNature,
  CreateCompanyInput,
  Industry,
  ResumeVersion,
  Status,
  UpdateResumeVersionInput,
} from '../../shared/types'

type CompanyForm = Omit<
  CreateCompanyInput,
  'aliases' | 'industryIds' | 'locations' | 'companyNature'
> & {
  companyNature: CompanyNature | null
  industryIds: number[]
  aliases: string[]
  locations: string[]
}

interface ManagementWorkspaceOptions {
  statuses: Ref<Status[]>
  industries: Ref<Industry[]>
  resumes: Ref<ResumeVersion[]>
  loadCompanies: () => Promise<void>
  loadOpportunities: () => Promise<void>
  loadAllOpportunities: () => Promise<void>
  loadCalendar: () => Promise<void>
  showError: (error: unknown) => void
  notifySuccess: (text: string) => void
  notifyError: (text: string) => void
}

export function useManagementWorkspace(options: ManagementWorkspaceOptions) {
  const { t } = useI18n()
  const showStatusModal = ref(false)
  const editingStatusId = ref<number | null>(null)
  const statusForm = ref({ label: '' })
  const showResumeModal = ref(false)
  const editingResumeId = ref<number | null>(null)
  const resumeForm = ref<UpdateResumeVersionInput>({ name: '', note: null })
  const showCompanyModal = ref(false)
  const editingCompanyId = ref<number | null>(null)
  const companyManagementSearch = ref('')
  const selectedCompanyIndustryId = ref<number | null>(null)
  const selectedCompanyLocations = ref<string[]>([])
  const selectedCompanyNatures = ref<CompanyNature[]>([])
  const companyOnlyRead = ref(false)
  const companyOnlyFavorite = ref(false)
  const managedCompanies = ref<Company[]>([])
  const managedCompaniesLoading = ref(false)
  const managedCompanyTotal = ref(0)
  const managedCompanyPage = ref(1)
  const managedCompanyPageSize = ref(10)
  let managedCompanyRequest = 0
  const companyAliasInput = ref('')
  const companyForm = ref<CompanyForm>({
    name: '',
    companyNature: null,
    industryIds: [],
    careerUrl: null,
    aliases: [],
    locations: [],
  })
  const showIndustryModal = ref(false)
  const editingIndustryId = ref<number | null>(null)
  const industryForm = ref<{ name: string; parentId: number | null }>({ name: '', parentId: null })

  async function loadManagedCompanies(): Promise<void> {
    // Reference lists are refreshed before this query. A deleted industry no
    // longer constrains company search, including deletions made through MCP.
    if (
      selectedCompanyIndustryId.value !== null &&
      !options.industries.value.some((item) => item.id === selectedCompanyIndustryId.value)
    ) {
      selectedCompanyIndustryId.value = null
      managedCompanyPage.value = 1
    }
    const request = ++managedCompanyRequest
    managedCompaniesLoading.value = true
    try {
      const result = await window.zhijiApi.companies.search({
        page: managedCompanyPage.value,
        pageSize: managedCompanyPageSize.value,
        keyword: companyManagementSearch.value,
        industryId: selectedCompanyIndustryId.value,
        locations: [...selectedCompanyLocations.value],
        companyNatures: [...selectedCompanyNatures.value],
        ...(companyOnlyRead.value ? { onlyRead: true } : {}),
        ...(companyOnlyFavorite.value ? { onlyFavorite: true } : {}),
      })
      if (request !== managedCompanyRequest) return
      managedCompanies.value = result.items
      managedCompanyTotal.value = result.total
      const lastPage = Math.max(1, Math.ceil(result.total / managedCompanyPageSize.value))
      if (managedCompanyPage.value > lastPage) {
        managedCompanyPage.value = lastPage
        await loadManagedCompanies()
      }
    } finally {
      if (request === managedCompanyRequest) managedCompaniesLoading.value = false
    }
  }

  function setManagedCompanyPage(page: number): void {
    managedCompanyPage.value = page
    void loadManagedCompanies().catch(options.showError)
  }

  function setManagedCompanyPageSize(pageSize: number): void {
    managedCompanyPageSize.value = pageSize
    managedCompanyPage.value = 1
    void loadManagedCompanies().catch(options.showError)
  }

  async function moveStatus(id: number, offset: number): Promise<void> {
    const reordered = reorderedIds(options.statuses.value, id, offset)
    if (!reordered) return
    try {
      options.statuses.value = await window.zhijiApi.statuses.reorder(reordered)
      options.notifySuccess(t('feedback.reorderSuccess'))
    } catch (error) {
      options.showError(error)
    }
  }

  async function moveIndustry(id: number, offset: number): Promise<void> {
    const parentId = options.industries.value.find((item) => item.id === id)!.parentId
    const reordered = reorderedIds(
      options.industries.value.filter((item) => item.parentId === parentId),
      id,
      offset,
    )
    if (!reordered) return
    try {
      options.industries.value = await window.zhijiApi.industries.reorder({
        parentId,
        order: reordered,
      })
      options.notifySuccess(t('feedback.reorderSuccess'))
    } catch (error) {
      options.showError(error)
    }
  }

  async function moveResume(id: number, offset: number): Promise<void> {
    const reordered = reorderedIds(options.resumes.value, id, offset)
    if (!reordered) return
    try {
      options.resumes.value = await window.zhijiApi.resumes.reorder(reordered)
      options.notifySuccess(t('feedback.reorderSuccess'))
    } catch (error) {
      options.showError(error)
    }
  }

  function openStatusEditor(status?: Status): void {
    editingStatusId.value = status?.id ?? null
    statusForm.value = { label: status?.label ?? '' }
    showStatusModal.value = true
  }

  async function saveStatus(): Promise<void> {
    if (!statusForm.value.label.trim()) {
      options.notifyError(t('error.required'))
      return
    }
    try {
      const isEditing = editingStatusId.value !== null
      const input = cloneDto(statusForm.value)
      if (isEditing) await window.zhijiApi.statuses.update(editingStatusId.value!, input)
      else await window.zhijiApi.statuses.create(input)
      options.statuses.value = await window.zhijiApi.statuses.list()
      showStatusModal.value = false
      await Promise.all([options.loadOpportunities(), options.loadAllOpportunities()])
      options.notifySuccess(t(isEditing ? 'feedback.editSuccess' : 'feedback.addSuccess'))
    } catch (error) {
      options.showError(error)
    }
  }

  async function deleteStatus(status: Status): Promise<void> {
    try {
      await window.zhijiApi.statuses.delete(status.id)
      options.statuses.value = options.statuses.value.filter((item) => item.id !== status.id)
      await options.loadOpportunities()
      options.notifySuccess(t('feedback.deleteSuccess'))
    } catch (error) {
      options.showError(error)
    }
  }

  async function importResume(): Promise<void> {
    try {
      const imported = await window.zhijiApi.resumes.import()
      if (!imported) return
      options.resumes.value = await window.zhijiApi.resumes.list()
      options.notifySuccess(t('feedback.importSuccess'))
    } catch (error) {
      options.showError(error)
    }
  }

  function openResumeEditor(resume: ResumeVersion): void {
    editingResumeId.value = resume.id
    resumeForm.value = { name: resume.name, note: resume.note }
    showResumeModal.value = true
  }

  async function saveResume(): Promise<void> {
    if (editingResumeId.value === null || !resumeForm.value.name?.trim()) {
      options.notifyError(t('error.required'))
      return
    }
    try {
      await window.zhijiApi.resumes.update(editingResumeId.value, cloneDto(resumeForm.value))
      options.resumes.value = await window.zhijiApi.resumes.list()
      showResumeModal.value = false
      await Promise.all([options.loadOpportunities(), options.loadAllOpportunities()])
      options.notifySuccess(t('feedback.editSuccess'))
    } catch (error) {
      options.showError(error)
    }
  }

  async function deleteResume(resume: ResumeVersion): Promise<void> {
    try {
      await window.zhijiApi.resumes.delete(resume.id)
      options.resumes.value = options.resumes.value.filter((item) => item.id !== resume.id)
      options.notifySuccess(t('feedback.deleteSuccess'))
    } catch (error) {
      options.showError(error)
    }
  }

  async function openResume(id: number): Promise<void> {
    try {
      await window.zhijiApi.resumes.open(id)
    } catch (error) {
      options.showError(error)
    }
  }

  function openIndustryEditor(industry?: Industry): void {
    editingIndustryId.value = industry?.id ?? null
    industryForm.value = {
      name: industry?.name ?? '',
      parentId: industry?.parentId ?? null,
    }
    showIndustryModal.value = true
  }

  async function saveIndustry(): Promise<void> {
    if (
      !industryForm.value.name.trim() ||
      ((!editingIndustryId.value ||
        options.industries.value.find((item) => item.id === editingIndustryId.value)?.parentId !==
          null) &&
        industryForm.value.parentId === null)
    ) {
      options.notifyError(t('error.required'))
      return
    }
    try {
      const isEditing = editingIndustryId.value !== null
      const { name, parentId } = industryForm.value
      if (isEditing)
        await window.zhijiApi.industries.update(editingIndustryId.value!, {
          name,
          ...(parentId === null ? {} : { parentId }),
        })
      else await window.zhijiApi.industries.create({ name, parentId: parentId! })
      options.industries.value = await window.zhijiApi.industries.list()
      await Promise.all([options.loadCompanies(), loadManagedCompanies()])
      showIndustryModal.value = false
      options.notifySuccess(t(isEditing ? 'feedback.editSuccess' : 'feedback.addSuccess'))
    } catch (error) {
      options.showError(error)
    }
  }

  async function deleteIndustry(industry: Industry): Promise<void> {
    try {
      await window.zhijiApi.industries.delete(industry.id)
      options.industries.value = await window.zhijiApi.industries.list()
      await Promise.all([options.loadCompanies(), loadManagedCompanies()])
      options.notifySuccess(t('feedback.deleteSuccess'))
    } catch (error) {
      options.showError(error)
    }
  }

  function openCompanyEditor(company?: Company): void {
    editingCompanyId.value = company?.id ?? null
    companyForm.value = {
      name: company?.name ?? '',
      companyNature: company?.companyNature ?? null,
      industryIds: company?.industryIds ? [...company.industryIds] : [],
      careerUrl: company?.careerUrl ?? null,
      aliases: company?.aliases ? [...company.aliases] : [],
      locations: company ? [...company.locations] : [],
    }
    companyAliasInput.value = ''
    showCompanyModal.value = true
  }

  function commitCompanyAliasInput(): void {
    const pendingAliases = companyAliasInput.value.split(/[,，\n]/)
    companyForm.value.aliases = normalizeAliases([...companyForm.value.aliases, ...pendingAliases])
    companyAliasInput.value = ''
  }

  function removeCompanyAlias(index: number): void {
    companyForm.value.aliases = companyForm.value.aliases.filter(
      (_alias, aliasIndex) => aliasIndex !== index,
    )
  }

  async function saveCompany(): Promise<void> {
    if (!companyForm.value.name.trim()) {
      options.notifyError(t('error.required'))
      return
    }
    const input = {
      name: companyForm.value.name,
      companyNature: companyForm.value.companyNature,
      industryIds: [...companyForm.value.industryIds],
      careerUrl: companyForm.value.careerUrl,
      aliases: normalizeAliases(companyForm.value.aliases),
      locations: [...companyForm.value.locations],
    }
    try {
      const isEditing = editingCompanyId.value !== null
      if (isEditing) await window.zhijiApi.companies.update(editingCompanyId.value!, input)
      else await window.zhijiApi.companies.create(input)
      await Promise.all([
        options.loadCompanies(),
        loadManagedCompanies(),
        options.loadOpportunities(),
        options.loadAllOpportunities(),
        options.loadCalendar(),
      ])
      showCompanyModal.value = false
      options.notifySuccess(t(isEditing ? 'feedback.editSuccess' : 'feedback.addSuccess'))
    } catch (error) {
      options.showError(error)
    }
  }

  async function toggleCompanyFavorite(company: Company): Promise<void> {
    try {
      await window.zhijiApi.companies.update(company.id, { isFavorite: !company.isFavorite })
      await options.loadCompanies()
      await loadManagedCompanies()
      options.notifySuccess(
        t(company.isFavorite ? 'feedback.unfavoriteSuccess' : 'feedback.favoriteSuccess'),
      )
    } catch (error) {
      options.showError(error)
    }
  }

  async function deleteCompany(company: Company): Promise<void> {
    try {
      await window.zhijiApi.companies.delete(company.id)
      await Promise.all([
        options.loadCompanies(),
        loadManagedCompanies(),
        options.loadOpportunities(),
      ])
      options.notifySuccess(t('feedback.deleteSuccess'))
    } catch (error) {
      options.showError(error)
    }
  }

  watch(
    [
      companyManagementSearch,
      selectedCompanyIndustryId,
      selectedCompanyLocations,
      selectedCompanyNatures,
      companyOnlyRead,
      companyOnlyFavorite,
    ],
    (_value, previous) => {
      managedCompanyPage.value = 1
      // Clearing a deleted reference happens inside loadManagedCompanies, which
      // already performs the query. Do not issue a second identical request.
      if (
        previous[0] === companyManagementSearch.value &&
        previous[2] === selectedCompanyLocations.value &&
        previous[3] === selectedCompanyNatures.value &&
        previous[4] === companyOnlyRead.value &&
        previous[5] === companyOnlyFavorite.value &&
        selectedCompanyIndustryId.value === null &&
        previous[1] !== null &&
        !options.industries.value.some((item) => item.id === previous[1])
      )
        return
      void loadManagedCompanies().catch(options.showError)
    },
  )

  return {
    showStatusModal,
    editingStatusId,
    statusForm,
    showResumeModal,
    editingResumeId,
    resumeForm,
    showCompanyModal,
    editingCompanyId,
    companyManagementSearch,
    selectedCompanyIndustryId,
    selectedCompanyLocations,
    selectedCompanyNatures,
    companyOnlyRead,
    companyOnlyFavorite,
    companyAliasInput,
    companyForm,
    showIndustryModal,
    editingIndustryId,
    industryForm,
    managedCompanies,
    managedCompaniesLoading,
    managedCompanyTotal,
    managedCompanyPage,
    managedCompanyPageSize,
    loadManagedCompanies,
    setManagedCompanyPage,
    setManagedCompanyPageSize,
    moveStatus,
    moveIndustry,
    moveResume,
    openStatusEditor,
    saveStatus,
    deleteStatus,
    importResume,
    openResumeEditor,
    saveResume,
    deleteResume,
    openResume,
    openIndustryEditor,
    saveIndustry,
    deleteIndustry,
    openCompanyEditor,
    commitCompanyAliasInput,
    removeCompanyAlias,
    saveCompany,
    toggleCompanyFavorite,
    deleteCompany,
  }
}

function cloneDto<T extends object>(value: T): T {
  return structuredClone(toRaw(value))
}

function reorderedIds<T extends { id: number }>(
  items: T[],
  id: number,
  offset: number,
): number[] | null {
  const reordered = items.map((item) => item.id)
  const index = reordered.indexOf(id)
  const target = index + offset
  if (index < 0 || target < 0 || target >= reordered.length) return null
  ;[reordered[index], reordered[target]] = [reordered[target], reordered[index]]
  return reordered
}

function normalizeAliases(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}
