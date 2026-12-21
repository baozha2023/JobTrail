import type { BrowserLoadingState, DiscoveryApi } from './job-discovery'
import type { ExamIdentity, ExamPaper, SaveExamAnswerInput, ExamPdfExportInput } from './exams'
export type ThemeMode = 'light' | 'dark' | 'system'
export type StatusFlowTheme = 'violet' | 'ocean' | 'gold'
export type Locale = 'zh-CN' | 'en-US'
export type CloseBehavior = 'tray' | 'quit'
export interface BackupImportConfirmation {
  requestId: string
  appVersion: string
  createdAt: string
}
export type { AppErrorCode } from './error-codes'
import type { AppErrorCode } from './error-codes'

export type McpErrorCode =
  | AppErrorCode
  | 'MCP_DISABLED'
  | 'CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_UNSUPPORTED'

export type AgentEventErrorCode = AppErrorCode

export interface McpConnectionInfo {
  command: string
  args: string[]
  env?: Record<string, string>
}

export type CompanyCatalogPhase = 'metadata' | 'download' | 'validation' | 'sync' | 'finalizing'

export interface CompanyCatalogProgress {
  phase: CompanyCatalogPhase
  progress: number
}

export interface CompanyCatalogStatus {
  formatVersion: number
  catalogVersion: number
  appliedAt: number
}

export interface CompanyCatalogUpdateResult {
  status: 'up-to-date' | 'updated'
  previousVersion: number
  currentVersion: number
  added: number
  updated: number
  adopted: number
  convertedToCustom: number
  unchanged: number
}

export type AppTourStepId =
  | 'opportunities'
  | 'calendar'
  | 'statuses'
  | 'industries'
  | 'resumes'
  | 'companies'
  | 'discovery'
  | 'agent'
  | 'settings'
export type DiscoveryTourStepId =
  | 'accounts'
  | 'account-list'
  | 'qr-panel'
  | 'platforms'
  | 'keyword'
  | 'city'
  | 'salary'
  | 'search'
  | 'results'
  | 'details'
  | 'new-search'
  | 'history'
export type TourProgress<T extends string> =
  | { status: 'pending' | 'completed' | 'skipped'; stepId: null }
  | { status: 'inProgress'; stepId: T }
export interface OnboardingProgress {
  app: TourProgress<AppTourStepId>
  discovery: TourProgress<DiscoveryTourStepId>
}
export type TourId = keyof OnboardingProgress

export interface AppConfig {
  configVersion: 2
  onboarding: OnboardingProgress
  themeMode: ThemeMode
  statusFlowTheme: StatusFlowTheme
  locale: Locale
  closeBehavior: CloseBehavior
  launchAtStartup: boolean
  companyReadValidityMonths: number
  mcp: {
    enabled: boolean
    requireWriteConfirmation: boolean
  }
  ai: {
    baseUrl: string
    modelId: string
    apiKey: string
    multimodal: boolean
    contextWindowK: number
    compactThresholdPercent: number
  }
}

export type AppConfigUpdate = Partial<
  Omit<AppConfig, 'configVersion' | 'mcp' | 'ai' | 'onboarding'>
> & {
  onboarding?: Partial<OnboardingProgress>
  mcp?: Partial<AppConfig['mcp']>
  ai?: Partial<AppConfig['ai']>
}

export interface AgentConversation {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  activity?: 'idle' | 'queued' | 'running' | 'waiting'
  queuePosition?: number
}

export interface AgentJobReceipt {
  jobId: string
  conversationId: string
  status: 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled'
}

export interface AgentQueueItem {
  id: string
  origin: 'internal' | 'external'
  operation: 'send' | 'compact' | 'resume'
  parts: AgentDraftPart[]
  attachments: AgentAttachment[]
  editing: boolean
  errorCode?: AgentEventErrorCode
}

export interface AgentQueueSnapshot {
  revision: number
  internal: AgentQueueItem[]
  external: AgentQueueItem[]
  failed: AgentQueueItem[]
  blocked: AgentQueueItem | null
}

export type AgentQueueEdit =
  | { action: 'begin' | 'cancel' | 'delete' | 'retry'; itemId: string }
  | { action: 'save'; itemId: string; parts: AgentDraftPart[]; attachmentIds: string[] }

export interface AgentJobSnapshot extends AgentJobReceipt {
  operation?: 'send' | 'compact' | 'resume'
  sequence: number
  queuePosition?: number
  liveText: string
  submittedParts?: AgentDraftPart[]
  submittedAttachments?: AgentAttachment[]
}

export interface AgentAttachment {
  id: string
  conversationId: string
  name: string
  mimeType: string
  sizeBytes: number
}

export type AgentReference =
  | { kind: 'resume'; id: number; name: string }
  | { kind: 'opportunity'; id: number; name: string }
  | { kind: 'company'; id: number; name: string }
  | { kind: 'industry'; id: number; name: string }
  | { kind: 'skill'; name: 'resume-match' | 'study' }
  | { kind: 'command'; name: 'compact' }

export type AgentDraftPart = { kind: 'text'; text: string } | AgentReference

export type AgentMessage =
  | { id: string; role: 'exam-paper'; paperId: string; attachments: [] }
  | { id: string; role: 'user'; parts: AgentDraftPart[]; attachments: AgentAttachment[] }
  | {
      id: string
      role: 'assistant'
      text: string
      incomplete?: boolean
      attachments: AgentAttachment[]
    }
  | {
      id: string
      role: 'tool'
      toolCallId: string
      name: string
      args: string
      result: string | null
      status: 'running' | 'waiting' | 'completed' | 'error'
      attachments: []
    }
  | {
      id: string
      role: 'compact'
      beforeTokens: number
      afterTokens: number
      status: 'completed' | 'skipped'
      attachments: []
    }

export interface AgentUsage {
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  contextTokens: number | null
  contextEstimated: boolean
  contextWindowTokens: number
}

export interface AgentHistory {
  queue?: AgentQueueSnapshot
  messages: AgentMessage[]
  pending: AgentPending | null
  usage: AgentUsage
  running: boolean
  job?: AgentJobSnapshot | null
}

export interface AgentQuestion {
  question: string
  options?: { label: string; description: string; recommended?: boolean }[]
}

export type AgentPending =
  | { kind: 'question'; questions: AgentQuestion[] }
  | { kind: 'confirmation'; message: string; fingerprint: string }

export interface AgentEvent {
  diagnostic?: import('./diagnostics').DiagnosticReference
  conversationId: string
  jobId?: string
  sequence?: number
  errorCode?: AgentEventErrorCode
  kind:
    | 'queue'
    | 'state'
    | 'title'
    | 'token'
    | 'tool-start'
    | 'tool-end'
    | 'done'
    | 'error'
    | 'pending'
    | 'usage'
    | 'compact'
  text?: string
  toolCallId?: string
  toolName?: string
  toolArgs?: string
  toolResult?: string
  toolStatus?: 'completed' | 'error'
  pending?: AgentPending
  usage?: AgentUsage
  compact?: Extract<AgentMessage, { role: 'compact' }>
  state?: 'idle' | 'queued' | 'running' | 'waiting'
  queuePosition?: number
  submissionState?: 'saved' | 'not-saved' | 'unknown'
  queue?: AgentQueueSnapshot
  job?: AgentJobSnapshot | null
}

export interface Status {
  id: number
  label: string
  sortOrder: number
  isBuiltin: boolean
  createdAt: number
  updatedAt: number
}

export type CompanyNature =
  | 'state_owned'
  | 'private'
  | 'foreign_invested'
  | 'public_institution'
  | 'social_organization'
  | 'other'

export interface CompanyNatureOption {
  code: CompanyNature
  name: string
  sortOrder: number
}

export interface CompanySummary {
  companyNature: CompanyNature | null
  id: number
  name: string
  industryIds: number[]
  industryName: string | null
  careerUrl: string | null
  lastReadAt: number | null
  aliases: string[]
  isBuiltin: boolean
  isFavorite: boolean
  createdAt: number
  updatedAt: number
}

export interface Company extends CompanySummary {
  locations: string[]
}

export interface Industry {
  parentId: number | null
  id: number
  name: string
  sortOrder: number
  isBuiltin: boolean
  createdAt: number
  updatedAt: number
}

export interface ResumeVersion {
  id: number
  name: string
  relativePath: string
  sizeBytes: number | null
  sha256: string | null
  note: string | null
  sortOrder: number
  createdAt: number
  updatedAt: number
}

export interface Opportunity {
  id: number
  companyId: number
  companyName: string
  title: string
  department: string | null
  location: string | null
  source: string | null
  jobUrl: string | null
  description: string | null
  statusId: number
  statusLabel: string
  resumeVersionId: number | null
  resumeVersionName: string | null
  discoveredAt: number | null
  appliedAt: number | null
  deadlineAt: number | null
  notes: string | null
  createdAt: number
  updatedAt: number
}

export type OpportunityStatusEventKind = 'created' | 'changed'

export interface OpportunityStatusEvent {
  id: number
  opportunityId: number
  statusId: number
  statusLabel: string
  occurredAt: number
  kind: OpportunityStatusEventKind
}

export interface OpportunityStatusFlow {
  opportunity: Opportunity
  events: OpportunityStatusEvent[]
}

export interface CalendarEvent {
  id: number
  opportunityId: number | null
  opportunityTitle: string | null
  opportunityJobUrl: string | null
  companyName: string | null
  title: string
  eventType: string
  startAt: number
  endAt: number
  isAllDay: boolean
  timezone: string
  location: string | null
  description: string | null
  reminderMinutes: number | null
  /** Read-only state derived from endAt and the current time. */
  isCompleted: boolean
  createdAt: number
  updatedAt: number
}

export interface CalendarReminderNotification {
  eventId: number
  startAt: number
}

export interface CreateCompanyInput {
  companyNature?: CompanyNature | null
  name: string
  locations?: string[]
  industryIds?: number[]
  careerUrl?: string | null
  aliases?: string[]
}

export type UpdateCompanyInput = Partial<CreateCompanyInput> & {
  isFavorite?: boolean
}

export interface CreateIndustryInput {
  name: string
  parentId: number
}

export interface ReorderIndustriesInput {
  parentId: number | null
  order: number[]
}

export type UpdateIndustryInput = Partial<CreateIndustryInput>

export interface CreateStatusInput {
  label: string
}

export type UpdateStatusInput = Partial<CreateStatusInput>

export interface UpdateResumeVersionInput {
  name?: string
  note?: string | null
}

export interface CreateOpportunityInput {
  companyId: number
  title: string
  department?: string | null
  location?: string | null
  source?: string | null
  jobUrl?: string | null
  description?: string | null
  statusId: number
  resumeVersionId?: number | null
  discoveredAt?: number | null
  appliedAt?: number | null
  deadlineAt?: number | null
  notes?: string | null
}

export type UpdateOpportunityInput = Partial<CreateOpportunityInput>

export interface PageQuery {
  page: number
  pageSize: number
}

export interface PageResult<T> extends PageQuery {
  items: T[]
  total: number
}

export interface CompanyQuery extends PageQuery {
  companyNatures?: CompanyNature[]
  keyword?: string
  industryId?: number | null
  locations?: string[]
  onlyRead?: boolean
  onlyFavorite?: boolean
}

export interface CompanyLocationQuery extends PageQuery {
  prefix?: string
}

export interface OpportunityQuery extends PageQuery {
  search?: string
  statusId?: number | null
  companyId?: number | null
}

export interface CreateCalendarEventInput {
  opportunityId?: number | null
  title: string
  eventType: string
  startAt: number
  endAt: number
  isAllDay?: boolean
  timezone?: string
  location?: string | null
  description?: string | null
  reminderMinutes?: number | null
}

export type UpdateCalendarEventInput = Partial<CreateCalendarEventInput>

export interface CalendarRange {
  startAt: number
  endAt: number
}

export interface ResumeImportResult extends ResumeVersion {
  originalExtension: string
}

export interface AppErrorShape {
  diagnostic?: import('./diagnostics').DiagnosticReference
  code: AppErrorCode
  message: string
  details?: Record<string, unknown>
}

export interface ZhijiApi {
  discovery: DiscoveryApi & {
    onBrowserLoading(listener: (state: BrowserLoadingState) => void): () => void
  }
  diagnostics: {
    openDirectory(): Promise<void>
    exportBundle(): Promise<'cancelled' | 'exported'>
  }
  exams: {
    exportPdf(input: ExamPdfExportInput): Promise<'exported' | 'cancelled'>
    get(input: ExamIdentity): Promise<ExamPaper>
    save(input: SaveExamAnswerInput): Promise<ExamPaper>
    submit(input: SaveExamAnswerInput): Promise<ExamPaper>
    grade(input: SaveExamAnswerInput): Promise<ExamPaper>
    reset(input: ExamIdentity): Promise<ExamPaper>
    onChanged(listener: (identity: ExamChangeEvent) => void): () => void
  }
  backup: {
    export(): Promise<'cancelled' | 'exported'>
    import(): Promise<'cancelled' | 'restarting'>
    confirmImport(requestId: string, confirmed: boolean): Promise<void>
    onImportConfirmation(listener: (confirmation: BackupImportConfirmation) => void): () => void
  }
  agent: {
    list(): Promise<AgentConversation[]>
    create(): Promise<AgentConversation>
    history(id: string): Promise<AgentHistory>
    rename(id: string, title: string): Promise<AgentConversation>
    delete(id: string): Promise<void>
    upload(id: string): Promise<AgentAttachment | null>
    uploadBytes(
      id: string,
      name: string,
      mimeType: string,
      bytes: Uint8Array,
    ): Promise<AgentAttachment>
    preview(id: string, attachmentId: string): Promise<string | null>
    openAttachment(id: string, attachmentId: string): Promise<void>
    removeUpload(id: string, attachmentId: string): Promise<void>
    send(
      id: string,
      parts: AgentDraftPart[],
      attachmentIds: string[],
      jobId: string,
    ): Promise<AgentJobReceipt>
    compact(id: string, jobId: string): Promise<AgentJobReceipt>
    resume(id: string, answer: string[] | boolean, jobId: string): Promise<AgentJobReceipt>
    cancel(id: string, jobId?: string): Promise<void>
    editQueue(id: string, edit: AgentQueueEdit): Promise<AgentQueueSnapshot>
    releaseQueueEdits(): Promise<void>
    reconcileQueue(id: string): Promise<AgentQueueSnapshot>
    submission(id: string, jobId: string): Promise<AgentJobReceipt | null>
    notifyDiscovery(
      id: string,
      target: import('./job-discovery').DiscoverySearchRecoveryTarget,
      jobId: string,
    ): Promise<AgentJobReceipt>
    saveSettings(ai: AppConfig['ai']): Promise<AppConfig>
    onEvent(listener: (event: AgentEvent) => void): () => void
  }
  data: {
    onExternalChange(listener: () => void): () => void
  }
  config: {
    get(): Promise<AppConfig>
    update(input: AppConfigUpdate): Promise<AppConfig>
  }
  mcp: {
    getConnectionInfo(): Promise<McpConnectionInfo>
  }
  statuses: {
    list(): Promise<Status[]>
    get(id: number): Promise<Status>
    create(input: CreateStatusInput): Promise<Status>
    update(id: number, input: UpdateStatusInput): Promise<Status>
    delete(id: number): Promise<void>
    reorder(order: number[]): Promise<Status[]>
  }
  industries: {
    list(): Promise<Industry[]>
    get(id: number): Promise<Industry>
    create(input: CreateIndustryInput): Promise<Industry>
    update(id: number, input: UpdateIndustryInput): Promise<Industry>
    delete(id: number): Promise<void>
    reorder(input: ReorderIndustriesInput): Promise<Industry[]>
  }
  companies: {
    listNatures(): Promise<CompanyNatureOption[]>
    search(query: CompanyQuery): Promise<PageResult<Company>>
    searchLocations(query: CompanyLocationQuery): Promise<PageResult<string>>
    list(): Promise<CompanySummary[]>
    get(id: number): Promise<Company>
    markRead(id: number): Promise<Company>
    create(input: CreateCompanyInput): Promise<Company>
    update(id: number, input: UpdateCompanyInput): Promise<Company>
    delete(id: number): Promise<void>
  }
  companyCatalog: {
    getStatus(): Promise<CompanyCatalogStatus>
    update(): Promise<CompanyCatalogUpdateResult>
    onProgress(listener: (progress: CompanyCatalogProgress) => void): () => void
  }
  resumes: {
    list(): Promise<ResumeVersion[]>
    get(id: number): Promise<ResumeVersion>
    import(): Promise<ResumeImportResult | null>
    open(id: number): Promise<void>
    update(id: number, input: UpdateResumeVersionInput): Promise<ResumeVersion>
    reorder(order: number[]): Promise<ResumeVersion[]>
    delete(id: number): Promise<void>
  }
  opportunities: {
    search(query: OpportunityQuery): Promise<PageResult<Opportunity>>
    list(): Promise<Opportunity[]>
    get(id: number): Promise<Opportunity>
    statusFlow(id: number): Promise<OpportunityStatusFlow>
    create(input: CreateOpportunityInput): Promise<Opportunity>
    update(id: number, input: UpdateOpportunityInput): Promise<Opportunity>
    delete(id: number): Promise<void>
    changeStatus(id: number, statusId: number): Promise<Opportunity>
  }
  calendar: {
    list(range: CalendarRange): Promise<CalendarEvent[]>
    get(id: number): Promise<CalendarEvent>
    create(input: CreateCalendarEventInput): Promise<CalendarEvent>
    update(id: number, input: UpdateCalendarEventInput): Promise<CalendarEvent>
    delete(id: number): Promise<void>
    onReminderClick(listener: (notification: CalendarReminderNotification) => void): () => void
  }
  system: {
    openExternal(url: string): Promise<void>
    isDevelopment(): Promise<boolean>
  }
}

export interface VelopackApi {
  getVersion(): Promise<string>
  rendererHealthy(): Promise<boolean>
  checkForUpdates(): Promise<import('velopack').UpdateInfo | null>
  downloadUpdates(attemptId: number): Promise<boolean>
  applyUpdates(attemptId: number): Promise<boolean>
  onProgress(listener: (progress: AppUpdateProgress) => void): () => void
  uninstall(): Promise<'started' | 'development' | 'unavailable'>
}

export interface AppUpdateProgress {
  attemptId: number
  stage: 'preserve' | 'transfer' | 'verify' | 'backup' | 'handoff'
  mode?: 'delta' | 'full'
  percentage?: number
}

export interface WindowControlsApi {
  minimize(): Promise<void>
  toggleMaximize(): Promise<boolean>
  close(): Promise<void>
}

export type ExamChangeEvent = ExamIdentity & { error?: AppErrorShape }
