import type Database from 'better-sqlite3'
import type {
  Company,
  CompanyNatureOption,
  CompanySummary,
  CompanyLocationQuery,
  CompanyQuery,
  CreateCompanyInput,
  UpdateCompanyInput,
} from '../../shared/types'
import { mapCompany, type CompanyAliasRow, type CompanyRow } from './row-mappers'
import { containsLikePattern } from './sql'
import type { CompanyLocationRepository } from './company-location-repository'
import { isCompanyRead } from '../../shared/company-read'

type SqliteDatabase = InstanceType<typeof Database>

const COMPANY_SELECT = 'SELECT c.*, NULL AS industry_name FROM companies c'

interface CompanyIndustryRow {
  company_id: number
  industry_id: number
  industry_name: string
}

export class CompanyRepository {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly locations: CompanyLocationRepository,
  ) {
    this.db.function('company_is_read', (lastReadAt: number | null, months: number, now: number) =>
      Number(isCompanyRead(lastReadAt, months, now)),
    )
  }

  listNatures(): CompanyNatureOption[] {
    return this.db
      .prepare(
        'SELECT code, name, sort_order AS sortOrder FROM company_natures ORDER BY sort_order',
      )
      .all() as CompanyNatureOption[]
  }

  hasNature(code: string): boolean {
    return this.db.prepare('SELECT 1 FROM company_natures WHERE code = ?').get(code) !== undefined
  }

  searchLocations(query: CompanyLocationQuery) {
    return this.locations.search(query)
  }

  search(
    query: CompanyQuery,
    readValidity: { months: number; now: number } | null,
  ): { items: Company[]; total: number } {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (readValidity) {
      clauses.push('company_is_read(c.last_read_at, ?, ?) = 1')
      params.push(readValidity.months, readValidity.now)
    }
    if (query.onlyFavorite) clauses.push('c.is_favorite = 1')
    if (query.companyNatures?.length) {
      clauses.push('c.company_nature IN (SELECT value FROM json_each(?))')
      params.push(JSON.stringify(query.companyNatures))
    }
    if (query.locations?.length) {
      clauses.push(`EXISTS (SELECT 1 FROM company_locations cl
        WHERE cl.company_id = c.id AND cl.location_id IN (
          SELECT id FROM locations WHERE name IN (SELECT value FROM json_each(?))
        ))`)
      params.push(JSON.stringify(query.locations))
    }
    if (query.keyword) {
      const value = containsLikePattern(query.keyword)
      clauses.push(
        "(c.name LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM company_aliases a WHERE a.company_id = c.id AND a.alias LIKE ? ESCAPE '\\'))",
      )
      params.push(value, value)
    }
    if (query.industryId !== null && query.industryId !== undefined) {
      clauses.push(
        'EXISTS (SELECT 1 FROM company_industries ci JOIN industries i ON i.id = ci.industry_id WHERE ci.company_id = c.id AND (i.id = ? OR i.parent_id = ?))',
      )
      params.push(query.industryId, query.industryId)
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : ''
    return this.db.transaction(() => {
      const total = (
        this.db.prepare(`SELECT COUNT(*) AS count FROM companies c${where}`).get(...params) as {
          count: number
        }
      ).count
      const rows = this.db
        .prepare(
          `${COMPANY_SELECT}${where}
           ORDER BY c.is_favorite DESC, c.name ASC, c.id ASC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, query.pageSize, (query.page - 1) * query.pageSize) as CompanyRow[]
      return { items: this.mapMany(rows), total }
    })()
  }

  list(): CompanyRow[] {
    return this.db
      .prepare(
        `${COMPANY_SELECT}
      ORDER BY c.is_favorite DESC, c.name ASC, c.id ASC
    `,
      )
      .all() as CompanyRow[]
  }

  get(id: number): CompanyRow | undefined {
    return this.db
      .prepare(
        `${COMPANY_SELECT}
      WHERE c.id = ?
    `,
      )
      .get(id) as CompanyRow | undefined
  }

  aliases(companyId: number): CompanyAliasRow[] {
    return this.db
      .prepare('SELECT * FROM company_aliases WHERE company_id = ? ORDER BY alias')
      .all(companyId) as CompanyAliasRow[]
  }

  industries(companyId: number): CompanyIndustryRow[] {
    return this.db
      .prepare(
        `
      SELECT ci.company_id, ci.industry_id, p.name || ' / ' || i.name AS industry_name
      FROM company_industries ci
      JOIN industries i ON i.id = ci.industry_id
      JOIN industries p ON p.id = i.parent_id
      WHERE ci.company_id = ?
      ORDER BY p.sort_order, p.id, i.sort_order, i.id
    `,
      )
      .all(companyId) as CompanyIndustryRow[]
  }

  mapMany(rows: CompanyRow[]): Company[] {
    const locations = this.locations.forCompanies(rows.map((row) => row.id))
    return this.mapSummaries(rows).map((company) => ({
      ...company,
      locations: locations.get(company.id) ?? [],
    }))
  }

  mapSummaries(rows: CompanyRow[]): CompanySummary[] {
    if (rows.length === 0) return []
    const companyIds = JSON.stringify(rows.map((row) => row.id))
    const aliases = this.db
      .prepare(
        `
      SELECT company_id, alias
      FROM company_aliases
      WHERE company_id IN (SELECT value FROM json_each(?))
      ORDER BY company_id, alias
    `,
      )
      .all(companyIds) as Array<Pick<CompanyAliasRow, 'company_id' | 'alias'>>
    const industries = this.db
      .prepare(
        `
      SELECT ci.company_id, ci.industry_id, p.name || ' / ' || i.name AS industry_name
      FROM company_industries ci
      JOIN industries i ON i.id = ci.industry_id
      JOIN industries p ON p.id = i.parent_id
      WHERE ci.company_id IN (SELECT value FROM json_each(?))
      ORDER BY ci.company_id, p.sort_order, p.id, i.sort_order, i.id
    `,
      )
      .all(companyIds) as CompanyIndustryRow[]
    const aliasesByCompany = new Map<number, string[]>()
    const industriesByCompany = new Map<number, number[]>()
    const industryNamesByCompany = new Map<number, string[]>()
    for (const alias of aliases) {
      const values = aliasesByCompany.get(alias.company_id) ?? []
      values.push(alias.alias)
      aliasesByCompany.set(alias.company_id, values)
    }
    for (const industry of industries) {
      const values = industriesByCompany.get(industry.company_id) ?? []
      values.push(industry.industry_id)
      industriesByCompany.set(industry.company_id, values)
      const names = industryNamesByCompany.get(industry.company_id) ?? []
      names.push(industry.industry_name)
      industryNamesByCompany.set(industry.company_id, names)
    }
    return rows.map((row) =>
      mapCompany(
        { ...row, industry_name: industryNamesByCompany.get(row.id)?.join(', ') ?? null },
        aliasesByCompany.get(row.id) ?? [],
        industriesByCompany.get(row.id) ?? [],
      ),
    )
  }

  create(input: CreateCompanyInput, timestamp: number): number {
    return this.db.transaction(() => {
      const result = this.db
        .prepare(
          `
        INSERT INTO companies (name, builtin_key, career_url, company_nature, last_read_at, is_favorite, created_at, updated_at)
        VALUES (?, NULL, ?, ?, NULL, 0, ?, ?)
      `,
        )
        .run(input.name, input.careerUrl ?? null, input.companyNature ?? null, timestamp, timestamp)
      const id = result.lastInsertRowid as number
      this.replaceIndustries(id, input.industryIds ?? [], timestamp)
      this.replaceAliases(id, input.aliases ?? [], timestamp)
      this.locations.synchronize(id, input.locations ?? [], timestamp)
      return id
    })()
  }

  update(id: number, input: UpdateCompanyInput, timestamp: number): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `
        UPDATE companies SET name = ?, career_url = ?, company_nature = ?, is_favorite = ?, updated_at = ? WHERE id = ?
      `,
        )
        .run(
          input.name,
          input.careerUrl ?? null,
          input.companyNature ?? null,
          input.isFavorite ? 1 : 0,
          timestamp,
          id,
        )
      if (input.industryIds !== undefined) this.replaceIndustries(id, input.industryIds, timestamp)
      if (input.aliases !== undefined) this.replaceAliases(id, input.aliases, timestamp)
      if (input.locations !== undefined)
        this.locations.deleteUnused(this.locations.synchronize(id, input.locations, timestamp))
    })()
  }

  markRead(id: number, timestamp: number): number {
    return this.db.transaction(
      () =>
        this.db
          .prepare('UPDATE companies SET last_read_at = ?, updated_at = ? WHERE id = ?')
          .run(timestamp, timestamp, id).changes,
    )()
  }

  delete(id: number): number {
    return this.db.transaction(() => {
      this.locations.deleteUnused(this.locations.synchronize(id, [], Date.now()))
      this.db.prepare('DELETE FROM company_industries WHERE company_id = ?').run(id)
      this.db.prepare('DELETE FROM company_aliases WHERE company_id = ?').run(id)
      return this.db.prepare('DELETE FROM companies WHERE id = ?').run(id).changes
    })()
  }

  countUsage(id: number): number {
    return (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM opportunities WHERE company_id = ?')
        .get(id) as { count: number }
    ).count
  }

  private replaceIndustries(companyId: number, industryIds: number[], timestamp: number): void {
    this.db.prepare('DELETE FROM company_industries WHERE company_id = ?').run(companyId)
    const insert = this.db.prepare(
      'INSERT INTO company_industries (company_id, industry_id, created_at) VALUES (?, ?, ?)',
    )
    industryIds.forEach((industryId) => insert.run(companyId, industryId, timestamp))
  }

  private replaceAliases(companyId: number, aliases: string[], timestamp: number): void {
    this.db.prepare('DELETE FROM company_aliases WHERE company_id = ?').run(companyId)
    const insert = this.db.prepare(
      'INSERT INTO company_aliases (company_id, alias, created_at) VALUES (?, ?, ?)',
    )
    aliases.forEach((alias) => insert.run(companyId, alias, timestamp))
  }

  map(row: CompanyRow) {
    const industries = this.industries(row.id)
    return {
      ...mapCompany(
        {
          ...row,
          industry_name: industries.map((industry) => industry.industry_name).join(', ') || null,
        },
        this.aliases(row.id).map((alias) => alias.alias),
        industries.map((industry) => industry.industry_id),
      ),
      locations: this.locations.forCompanies([row.id]).get(row.id) ?? [],
    }
  }
}
