import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isCompanyRead } from '../src/shared/company-read'
import type { CompanyQuery, CreateCompanyInput } from '../src/shared/types'
import { ConfigService, type AppPaths } from '../src/main/config'
import { parseCompanyQuery } from '../src/main/ipc/validators'
import { MCP_TOOLS } from '../src/main/mcp-contracts'
import { createServiceContainer } from '../src/main/service-container'

describe('company read validity', () => {
  it('preserves local calendar month overflow and expires at the exact deadline', () => {
    const readAt = new Date(2026, 0, 31, 10, 30).getTime()
    const expiresAt = new Date(2026, 2, 3, 10, 30).getTime()
    expect(isCompanyRead(null, 1, expiresAt - 1)).toBe(false)
    expect(isCompanyRead(readAt, 1, expiresAt - 1)).toBe(true)
    expect(isCompanyRead(readAt, 1, expiresAt)).toBe(false)
    expect(isCompanyRead(readAt, 1, expiresAt + 1)).toBe(false)
    expect(isCompanyRead(readAt, 2, expiresAt)).toBe(true)
  })
})

describe('company preference search filters', () => {
  let root: string
  let paths: AppPaths
  let config: ConfigService
  let container: ReturnType<typeof createServiceContainer>
  const now = new Date(2026, 10, 13, 12).getTime()
  const query = { page: 1, pageSize: 100, keyword: 'Preference fixture' }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'company-preferences-'))
    paths = {
      root,
      data: path.join(root, 'data'),
      database: path.join(root, 'data', 'zhiji.db'),
      config: path.join(root, 'config.json'),
      resumes: path.join(root, 'resumes'),
      chatUploads: path.join(root, 'chat-uploads'),
    }
    config = new ConfigService(paths)
    container = createServiceContainer(paths, false, { config })
    vi.spyOn(Date, 'now').mockReturnValue(now)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    container.database.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  function createCompany(
    suffix: string,
    readAt: number | null,
    favorite: boolean,
    input: Partial<CreateCompanyInput> = {},
  ) {
    const company = container.services.companies.create({
      name: `Preference fixture ${suffix}`,
      ...input,
    })
    container.services.companies.update(company.id, { isFavorite: favorite })
    container.database.db
      .prepare('UPDATE companies SET last_read_at = ? WHERE id = ?')
      .run(readAt, company.id)
    return company.id
  }

  it('combines preferences with all search groups before counting and paging', () => {
    const industry = container.services.industries.list().find((item) => item.parentId !== null)!
    const input: Partial<CreateCompanyInput> = {
      companyNature: 'private',
      industryIds: [industry.id],
      locations: ['上海'],
    }
    const first = createCompany('A', now, true, input)
    const second = createCompany('B', now, true, input)
    const readOnly = createCompany('C', now, false, input)
    const unread = createCompany('D', null, true, input)
    const expired = createCompany('E', new Date(2026, 7, 13, 12).getTime(), true, input)
    const otherNature = createCompany('F', now, true, { ...input, companyNature: 'other' })
    const otherLocation = createCompany('G', now, true, { ...input, locations: ['北京'] })
    const otherIndustry = container.services.industries
      .list()
      .find((item) => item.parentId !== null && item.id !== industry.id)!
    const otherIndustryCompany = createCompany('H', now, true, {
      ...input,
      industryIds: [otherIndustry.id],
    })
    const search = container.services.companies
    expect(search.search({ ...query, onlyRead: true }).items.map((item) => item.id)).toEqual([
      first,
      second,
      otherNature,
      otherLocation,
      otherIndustryCompany,
      readOnly,
    ])
    expect(search.search({ ...query, onlyFavorite: true }).items.map((item) => item.id)).toEqual([
      first,
      second,
      unread,
      expired,
      otherNature,
      otherLocation,
      otherIndustryCompany,
    ])
    const combined: CompanyQuery = {
      ...query,
      pageSize: 1,
      onlyRead: true,
      onlyFavorite: true,
      industryId: industry.id,
      companyNatures: ['private'],
      locations: ['上海'],
    }
    expect(search.search(combined)).toMatchObject({ total: 2, items: [{ id: first }] })
    expect(search.search({ ...combined, page: 2 })).toMatchObject({
      total: 2,
      items: [{ id: second }],
    })
    expect(search.search({ ...combined, page: 3 })).toMatchObject({ total: 2, items: [] })
    expect(search.search({ ...query, onlyRead: false, onlyFavorite: false })).toEqual(
      search.search(query),
    )
  })

  it('uses the current validated configuration and local month-end validity in SQL', () => {
    const readAt = new Date(2026, 0, 31, 10, 30).getTime()
    const expiresAt = new Date(2026, 2, 3, 10, 30).getTime()
    const id = createCompany('Month end', readAt, true)
    const search = container.services.companies
    config.update({ companyReadValidityMonths: 1 })
    vi.mocked(Date.now).mockReturnValue(expiresAt - 1)
    expect(search.search({ ...query, onlyRead: true })).toMatchObject({
      total: 1,
      items: [{ id }],
    })
    vi.mocked(Date.now).mockReturnValue(expiresAt)
    expect(search.search({ ...query, onlyRead: true })).toMatchObject({ total: 0, items: [] })
    config.update({ companyReadValidityMonths: 2 })
    expect(search.search({ ...query, onlyRead: true })).toMatchObject({
      total: 1,
      items: [{ id }],
    })
    vi.mocked(Date.now).mockClear()
    search.search({ ...query, onlyRead: true })
    expect(Date.now).toHaveBeenCalledOnce()
  })

  it('accepts both booleans at IPC and MCP boundaries and executes the shared search service', async () => {
    const id = createCompany('Boundary', now, true)
    const descriptor = MCP_TOOLS.find((tool) => tool.name === 'search_companies')!
    const filters = { ...query, onlyRead: true, onlyFavorite: true }
    expect(parseCompanyQuery(filters)).toEqual(filters)
    expect(descriptor.inputSchema.safeParse(filters).success).toBe(true)
    expect(parseCompanyQuery({ ...query, onlyRead: false, onlyFavorite: false })).toMatchObject({
      onlyRead: false,
      onlyFavorite: false,
    })
    expect(
      descriptor.inputSchema.safeParse({ ...query, onlyRead: false, onlyFavorite: false }).success,
    ).toBe(true)
    if (!descriptor.readOnly) throw new Error('Expected read-only company search')
    expect(
      await descriptor.execute(container.services, filters, new AbortController().signal),
    ).toMatchObject({ total: 1, items: [{ id }] })
  })

  it.each(['onlyRead', 'onlyFavorite'] as const)(
    'rejects non-boolean %s at IPC, MCP and Service boundaries',
    (field) => {
      const descriptor = MCP_TOOLS.find((tool) => tool.name === 'search_companies')!
      for (const value of [null, 0, 1, 'true', 'false', '', [], {}]) {
        const invalid = { ...query, [field]: value }
        expect(() => parseCompanyQuery(invalid)).toThrowError(
          expect.objectContaining({ code: 'VALIDATION_ERROR' }),
        )
        expect(descriptor.inputSchema.safeParse(invalid).success).toBe(false)
        expect(() =>
          container.services.companies.search(invalid as unknown as CompanyQuery),
        ).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
      }
    },
  )
})
