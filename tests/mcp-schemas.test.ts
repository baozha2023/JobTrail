import { describe, expect, it } from 'vitest'
import { MCP_TOOLS } from '../src/main/mcp-contracts'

function schema(name: string) {
  const tool = MCP_TOOLS.find((item) => item.name === name)
  if (!tool) throw new Error(`Missing MCP tool ${name}`)
  return tool.inputSchema
}

describe('MCP input schemas', () => {
  it('limits status filters, progress previews and history to the supported arguments', () => {
    const status = schema('get_job_platform_status')
    expect(status.parse({})).toEqual({ check: false })
    expect(status.parse({ platforms: ['boss'], city: ' 北京 ' })).toEqual({
      check: false,
      platforms: ['boss'],
      city: '北京',
    })
    for (const input of [
      { platforms: [] },
      { platforms: ['boss', 'boss'] },
      { platforms: ['unknown'] },
      { city: '全国' },
      { city: 'x'.repeat(51) },
      { check: 1 },
      { format: 'full' },
    ])
      expect(status.safeParse(input).success).toBe(false)
    const runId = '11111111-1111-4111-8111-111111111111'
    const progress = schema('get_job_search')
    expect(progress.parse({ runId })).toEqual({ runId, includePreview: false })
    expect(progress.safeParse({ runId, includePreview: 1 }).success).toBe(false)
    expect(schema('list_job_search_history').safeParse({ keyword: 'Java' }).success).toBe(false)
    expect(schema('list_discovered_jobs').safeParse({ runId, page: 2 }).success).toBe(false)
    expect(schema('get_discovered_job').safeParse({ jobId: 'local', viewId: runId }).success).toBe(
      false,
    )
    for (const company of [{}, { companyId: 1, newCompanyName: 'Acme' }, { companyId: 0 }])
      expect(
        schema('save_discovered_job').safeParse({ jobId: 'local', statusId: 1, ...company })
          .success,
      ).toBe(false)
  })

  it('rejects invalid identifiers, empty updates and unknown fields', () => {
    expect(schema('get_status').safeParse({ id: 0 }).success).toBe(false)
    expect(schema('update_status').safeParse({ id: 1, input: {} }).success).toBe(false)
    expect(
      schema('create_company').safeParse({ input: { name: 'Acme', unexpected: true } }).success,
    ).toBe(false)
  })

  it('rejects invalid time ranges and order arrays', () => {
    expect(
      schema('create_calendar_event').safeParse({
        input: {
          title: 'point',
          eventType: '面试',
          startAt: 1000,
          endAt: 1000,
          reminderMinutes: 0,
        },
      }).success,
    ).toBe(false)
    expect(
      schema('list_calendar_events').safeParse({ range: { startAt: 20, endAt: 10 } }).success,
    ).toBe(false)
    expect(schema('reorder_statuses').safeParse({ order: [1, 1] }).success).toBe(false)
    expect(schema('reorder_statuses').safeParse({ order: [] }).success).toBe(false)
  })
})
