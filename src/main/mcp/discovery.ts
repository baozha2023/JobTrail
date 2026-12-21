import { z } from 'zod'
import {
  discoveryJobOutputSchema,
  DISCOVERY_HISTORY_PAGE_SIZE,
  discoveryRunOutputSchema,
  discoveryStatusOutputSchema,
  jobListSchema,
  needsHumanAction,
  platformNames,
  searchQuerySchema,
  sourceProgressSchema,
  type DiscoveredJob,
  type JobPage,
  type PlatformStatus,
  type SearchRun,
  type SourceState,
} from '../../shared/job-discovery'

const actionSchema = z.enum(['login', 'verify']).nullable()
function action(state: SourceState | PlatformStatus['state']): z.infer<typeof actionSchema> {
  if (!needsHumanAction(state)) return null
  return state === 'challenge' ? 'verify' : 'login'
}

export const platformStatusInput = z.strictObject({
  check: z.boolean().default(false),
  platforms: searchQuerySchema.shape.platforms.optional(),
  city: searchQuerySchema.shape.city.removeDefault().optional(),
})
export const platformStatusOutput = z.strictObject({
  items: z.array(
    z.strictObject({
      platform: discoveryStatusOutputSchema.shape.platform,
      name: z.string(),
      state: discoveryStatusOutputSchema.shape.state,
      checkedAt: discoveryStatusOutputSchema.shape.checkedAt,
      citySupported: z.boolean().nullable(),
      action: actionSchema,
    }),
  ),
})
export function platformStatus(
  items: PlatformStatus[],
  { platforms, city }: z.output<typeof platformStatusInput>,
) {
  return {
    items: items
      .filter(({ platform }) => !platforms || platforms.includes(platform))
      .map(({ platform, state, checkedAt, capabilities }) => ({
        platform,
        name: platformNames[platform],
        state,
        checkedAt,
        citySupported: city ? capabilities.cities.includes(city) : null,
        action: action(state),
      })),
  }
}

// Source messages can also contain website evidence. Only known reason codes may leave Main.
const reasonSchema = z.enum([
  'authentication_check_inconclusive',
  'cursor_expired_restarted',
  'cached_results',
  'no_growth',
  'batch_save_failed',
  'site_request_failed',
])
const historySource = sourceProgressSchema.pick({ platform: true, state: true, count: true })
const historyItem = z.strictObject({
  id: z.string().uuid(),
  createdAt: z.number().int().nonnegative(),
  query: searchQuerySchema,
  state: discoveryRunOutputSchema.shape.state,
  sources: z.array(historySource),
})
const pagination = {
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  hasMore: z.boolean(),
}
export const historyOutput = z.strictObject({
  ...pagination,
  pageSize: z.literal(DISCOVERY_HISTORY_PAGE_SIZE),
  items: z.array(historyItem),
})
export function searchHistory(
  { items, total }: { items: SearchRun[]; total: number },
  page: number,
): z.infer<typeof historyOutput> {
  return {
    items: items.map(({ id, createdAt, query, state, sources }) => ({
      id,
      createdAt,
      query,
      state,
      sources: sources.map(({ platform, state, count }) => ({ platform, state, count })),
    })),
    total,
    page,
    pageSize: DISCOVERY_HISTORY_PAGE_SIZE,
    hasMore: page * DISCOVERY_HISTORY_PAGE_SIZE < total,
  }
}

export const searchSummarySchema = historyItem.omit({ createdAt: true }).extend({
  sources: z.array(
    historySource.extend({
      actualCity: z.string().nullable(),
      action: actionSchema,
      reason: reasonSchema.nullable(),
    }),
  ),
})
export type SearchSummary = z.infer<typeof searchSummarySchema>
export const searchOutput = z.strictObject({ item: searchSummarySchema })
export function searchSummary({ id, state, query, sources }: SearchRun): SearchSummary {
  return {
    id,
    state,
    query,
    sources: sources.map(({ platform, state, count, remote, message }) => ({
      platform,
      state,
      count,
      actualCity: remote.city || null,
      action: action(state),
      reason: reasonSchema.safeParse(message).data ?? null,
    })),
  }
}

const job = discoveryJobOutputSchema.shape
// Project the Service DTO through explicit fields. Published results reject extra keys.
const jobSummary = z.object({
  id: job.id,
  observationId: job.observationId,
  platform: job.platform,
  title: job.title,
  company: job.company,
  city: job.city,
  salary: job.salary,
  experience: job.experience,
  education: job.education,
  detailRead: job.detailRead,
  savedOpportunityId: job.savedOpportunityId,
  possibleDuplicate: job.possibleDuplicate,
  removedFromCurrentSearch: job.removedFromCurrentSearch,
})
const pageSizeSchema = jobListSchema.shape.pageSize.removeDefault()
export const jobPageOutput = z.strictObject({
  ...pagination,
  viewId: z.string().uuid(),
  pageSize: pageSizeSchema,
  items: z.array(z.strictObject(jobSummary.shape)),
})
export function jobPage({ viewId, items, total, page, pageSize }: JobPage) {
  return {
    viewId,
    items: items.map((item) => jobSummary.parse(item)),
    total,
    page,
    pageSize: pageSizeSchema.parse(pageSize),
    hasMore: page * pageSize < total,
  }
}
export const progressInput = z.strictObject({
  runId: z.string().uuid(),
  includePreview: z.boolean().default(false),
})
export const progressOutput = searchOutput.extend({ preview: jobPageOutput.optional() })
export function previewInput(runId: string) {
  return { runId, page: 1, pageSize: 10, sort: 'relevance' } as const
}

const detail = jobSummary.extend({
  url: job.url,
  jd: job.jd,
  salaryMin: job.salaryMin,
  salaryMax: job.salaryMax,
  recruitment: job.recruitment,
  employment: job.employment,
  readAt: job.readAt,
  detailReadAt: job.detailReadAt,
  missing: job.missing,
})
export const jobDetailOutput = z.strictObject({ item: z.strictObject(detail.shape) })
export function jobDetail(item: DiscoveredJob) {
  return detail.parse(item)
}
