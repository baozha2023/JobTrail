import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppPaths } from '../src/main/config'
import { BUNDLED_COMPANY_CATALOG, BUNDLED_COMPANY_CATALOG_HASH } from '../src/main/company-catalog'
import { DatabaseManager } from '../src/main/database'
import { OpportunityStatusEventRepository } from '../src/main/repositories/opportunity-status-event-repository'
import { FileStorageService } from '../src/main/file-storage'
import { createServices, type Services } from '../src/main/service-container'
import { AppServiceError } from '../src/main/services/errors'
import { UnitOfWork } from '../src/main/services/unit-of-work'
import { updateFreezePath } from '../src/main/update-freeze'
import { parseCompany } from '../src/main/ipc/validators'

describe('职迹最终数据库结构和业务服务', () => {
  const builtinCompanies = BUNDLED_COMPANY_CATALOG.companies
  let root: string
  let paths: AppPaths
  let database: DatabaseManager | undefined
  let services: Services
  let files: FileStorageService
  let unitOfWork: UnitOfWork

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiji-test-'))
    paths = {
      root,
      config: path.join(root, 'config.json'),
      data: path.join(root, 'data'),
      database: path.join(root, 'data', 'zhiji.db'),
      resumes: path.join(root, 'resumes'),
      chatUploads: path.join(root, 'chat-uploads'),
    }
    database = new DatabaseManager(paths)
    files = new FileStorageService(paths)
    unitOfWork = new UnitOfWork(database.db, paths.root)
    services = createServices(unitOfWork, database, files, false)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    database?.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('blocks business writes while an update snapshot is being prepared', () => {
    const freeze = updateFreezePath(paths.root)
    fs.mkdirSync(path.dirname(freeze), { recursive: true })
    fs.writeFileSync(freeze, '')
    expect(() => services.companies.create({ name: '冻结期间' })).toThrow('应用正在更新')
    expect(services.companies.list()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: '冻结期间' })]),
    )
    fs.rmSync(freeze)
    expect(services.companies.create({ name: '冻结解除' }).name).toBe('冻结解除')
  })

  it('backs up committed WAL data for update rollback without closing the live database', async () => {
    database!.db.exec('CREATE TABLE snapshot_probe(value TEXT NOT NULL)')
    database!.db.prepare('INSERT INTO snapshot_probe(value) VALUES (?)').run('before-update')
    const snapshot = path.join(root, 'rollback.db')
    await database!.snapshotForUpdate(snapshot)
    const saved = new Database(snapshot, { readonly: true })
    try {
      expect(
        (saved.prepare('SELECT value FROM snapshot_probe').get() as { value: string }).value,
      ).toBe('before-update')
      expect(saved.pragma('user_version', { simple: true })).toBe(10)
    } finally {
      saved.close()
    }
    database!.db.prepare('INSERT INTO snapshot_probe(value) VALUES (?)').run('after-update')
  })

  it.each([
    ['missing table', 'DROP TABLE discovery_platforms'],
    ['missing column', 'ALTER TABLE discovery_sources DROP COLUMN message'],
    ['extra column', 'ALTER TABLE discovery_sources ADD COLUMN legacy_count INTEGER'],
    ['missing index', 'DROP INDEX idx_discovery_job_current'],
    ['extra table', 'CREATE TABLE discovery_legacy_jobs(id TEXT)'],
  ])('rejects v9 with %s without repairing its schema', (_name, mutation) => {
    database!.db.exec(mutation)
    const schema = database!.db.prepare('SELECT * FROM sqlite_master ORDER BY name').all()
    database!.close()
    database = undefined
    expect(() => new DatabaseManager(paths)).toThrow(/persistent schema/)
    const unchanged = new Database(paths.database, { readonly: true })
    try {
      expect(unchanged.pragma('user_version', { simple: true })).toBe(10)
      expect(unchanged.prepare('SELECT * FROM sqlite_master ORDER BY name').all()).toEqual(schema)
    } finally {
      unchanged.close()
    }
  })

  it('creates schema v9 before seeding and has no physical foreign key', () => {
    const names = (
      database!.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string
      }>
    ).map((item) => item.name)
    expect(names).toEqual(
      expect.arrayContaining([
        'statuses',
        'industries',
        'companies',
        'company_industries',
        'company_aliases',
        'builtin_company_catalog_state',
        'resume_versions',
        'opportunities',
        'opportunity_status_events',
        'calendar_events',
        'calendar_event_reminders',
      ]),
    )
    expect(names).not.toEqual(
      expect.arrayContaining(['schema_migrations', 'app_settings', 'opportunity_status_history']),
    )
    expect(
      (database!.db.prepare('SELECT COUNT(*) AS count FROM industries').get() as { count: number })
        .count,
    ).toBe(117)
    expect(services.industries.list().filter((item) => item.parentId === null)).toHaveLength(20)
    expect(services.industries.list().filter((item) => item.parentId !== null)).toHaveLength(97)
    expect(
      services.statuses
        .list()
        .map((status) => ({ id: status.id, label: status.label, sortOrder: status.sortOrder })),
    ).toEqual([
      { id: 1, label: '感兴趣', sortOrder: 1 },
      { id: 2, label: '待投递', sortOrder: 2 },
      { id: 3, label: '已投递', sortOrder: 3 },
      { id: 4, label: '初筛', sortOrder: 4 },
      { id: 5, label: '笔试', sortOrder: 5 },
      { id: 6, label: 'AI面试', sortOrder: 6 },
      { id: 7, label: '一面', sortOrder: 7 },
      { id: 8, label: '二面', sortOrder: 8 },
      { id: 9, label: '三面', sortOrder: 9 },
      { id: 10, label: 'HR面', sortOrder: 10 },
      { id: 11, label: 'Offer', sortOrder: 11 },
      { id: 12, label: '淘汰', sortOrder: 12 },
      { id: 13, label: '主动放弃', sortOrder: 13 },
    ])
    expect(
      (database!.db.prepare('SELECT COUNT(*) AS count FROM companies').get() as { count: number })
        .count,
    ).toBe(builtinCompanies.length)
    expect(
      database!.db
        .prepare(
          'SELECT id, name, builtin_key AS builtinKey, career_url AS careerUrl, last_read_at AS lastReadAt, is_favorite AS isFavorite FROM companies ORDER BY id',
        )
        .all(),
    ).toEqual(
      builtinCompanies.map(({ name, builtinKey, careerUrl }, index) => ({
        id: index + 1,
        name,
        builtinKey,
        careerUrl,
        lastReadAt: null,
        isFavorite: 0,
      })),
    )
    expect(
      database!.db
        .prepare(
          'SELECT company_id AS companyId, industry_id AS industryId FROM company_industries ORDER BY company_id, industry_id',
        )
        .all(),
    ).toEqual(
      builtinCompanies.flatMap((company, index) =>
        company.industryKeys
          .map(
            (key) =>
              (
                database!.db
                  .prepare('SELECT id FROM industries WHERE builtin_key = ?')
                  .get(key) as { id: number }
              ).id,
          )
          .sort((a, b) => a - b)
          .map((industryId) => ({ companyId: index + 1, industryId })),
      ),
    )
    expect(
      database!.db
        .prepare(
          'SELECT company_id AS companyId, alias FROM company_aliases ORDER BY company_id, id',
        )
        .all(),
    ).toEqual(
      builtinCompanies.flatMap((company, index) =>
        company.aliases.map((alias) => ({ companyId: index + 1, alias })),
      ),
    )
    expect(
      (
        database!.db
          .prepare(
            'SELECT COUNT(*) AS count FROM companies c WHERE NOT EXISTS (SELECT 1 FROM company_industries ci WHERE ci.company_id = c.id)',
          )
          .get() as { count: number }
      ).count,
    ).toBe(0)
    expect(database!.db.pragma('user_version', { simple: true })).toBe(10)
    expect(
      database!.db.prepare('SELECT * FROM builtin_company_catalog_state WHERE id = 1').get(),
    ).toEqual({
      id: 1,
      format_version: BUNDLED_COMPANY_CATALOG.formatVersion,
      catalog_version: BUNDLED_COMPANY_CATALOG.catalogVersion,
      content_sha256: BUNDLED_COMPANY_CATALOG_HASH,
      applied_at: expect.any(Number),
    })
    const resumeColumns = (
      database!.db.prepare('PRAGMA table_info(resume_versions)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    expect(resumeColumns).toEqual(expect.arrayContaining(['sort_order']))
    expect(resumeColumns).not.toContain('is_active')
    const companyColumns = (
      database!.db.prepare('PRAGMA table_info(companies)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    expect(companyColumns).toContain('last_read_at')
    expect(companyColumns).toContain('builtin_key')
    expect(companyColumns).not.toContain('is_builtin')
    expect(companyColumns).not.toContain('industry_id')
    for (const table of [
      'companies',
      'company_industries',
      'company_aliases',
      'opportunities',
      'opportunity_status_events',
      'calendar_events',
      'calendar_event_reminders',
    ])
      expect(database!.db.prepare(`PRAGMA foreign_key_list(${table})`).all()).toHaveLength(0)
    expect(
      database!.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_company_industries_industry_id'",
        )
        .get(),
    ).toBeDefined()
    expect(
      database!.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_calendar_event_reminders_event_id'",
        )
        .get(),
    ).toBeUndefined()
  })

  it('keeps built-in company seed data internally consistent', () => {
    expect(builtinCompanies).toHaveLength(BUNDLED_COMPANY_CATALOG.companies.length)
    expect(new Set(builtinCompanies.map((company) => company.name)).size).toBe(
      builtinCompanies.length,
    )
    expect(new Set(builtinCompanies.map((company) => company.builtinKey)).size).toBe(
      builtinCompanies.length,
    )
    for (const company of builtinCompanies) {
      expect(company.builtinKey).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      )
      expect(company.name).toBe(company.name.trim())
      expect(company.name.length).toBeGreaterThan(0)
      expect(company.industryKeys.length).toBeGreaterThan(0)
      expect(
        company.industryKeys.every((key) =>
          BUNDLED_COMPANY_CATALOG.industries.some(
            (item) => item.builtinKey === key && item.parentKey !== null,
          ),
        ),
      ).toBe(true)
      expect(new Set(company.industryKeys).size).toBe(company.industryKeys.length)
      expect(company.aliases.every((alias) => alias.length > 0 && alias === alias.trim())).toBe(
        true,
      )
      expect(new Set(company.aliases).size).toBe(company.aliases.length)
      expect(company.aliases).not.toContain(company.name)
      if (company.careerUrl)
        expect(['http:', 'https:']).toContain(new URL(company.careerUrl).protocol)
    }
  })

  it('fails before executing schema SQL for an unsupported database version', () => {
    const unsupportedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiji-version-'))
    const unsupportedDatabasePath = path.join(unsupportedRoot, 'data', 'zhiji.db')
    fs.mkdirSync(path.dirname(unsupportedDatabasePath), { recursive: true })
    const rawDatabase = new Database(unsupportedDatabasePath)
    rawDatabase.pragma('user_version = 11')
    rawDatabase.close()
    const originalHash = createHash('sha256')
      .update(fs.readFileSync(unsupportedDatabasePath))
      .digest('hex')
    const unsupportedPaths: AppPaths = {
      root: unsupportedRoot,
      config: path.join(unsupportedRoot, 'config.json'),
      data: path.join(unsupportedRoot, 'data'),
      database: unsupportedDatabasePath,
      resumes: path.join(unsupportedRoot, 'resumes'),
      chatUploads: path.join(unsupportedRoot, 'chat-uploads'),
    }

    try {
      expect(() => new DatabaseManager(unsupportedPaths)).toThrow('不支持的数据库结构版本')
      expect(
        createHash('sha256').update(fs.readFileSync(unsupportedDatabasePath)).digest('hex'),
      ).toBe(originalHash)
      expect(fs.readdirSync(path.dirname(unsupportedDatabasePath))).toEqual(['zhiji.db'])
      const inspection = new Database(unsupportedDatabasePath, { readonly: true })
      expect(
        inspection.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all(),
      ).toHaveLength(0)
      inspection.close()
    } finally {
      fs.rmSync(unsupportedRoot, { recursive: true, force: true })
    }
  })

  it('does not automatically reconstruct events for an existing opportunity', () => {
    const company = services.companies.create({ name: '无历史公司' })
    const opportunity = services.opportunities.create({
      companyId: company.id,
      title: '已有岗位',
      statusId: services.statuses.list()[0].id,
    })
    database!.db
      .prepare('DELETE FROM opportunity_status_events WHERE opportunity_id = ?')
      .run(opportunity.id)
    database!.close()
    database = new DatabaseManager(paths)
    services = createServices(new UnitOfWork(database.db, paths.root), database, files, false)

    expect(services.opportunities.statusFlow(opportunity.id).events).toEqual([])
  })

  it('records actual status changes once and preserves historical labels', () => {
    const company = services.companies.create({ name: '流转测试公司' })
    const first = services.statuses.create({ label: '初始状态' })
    const second = services.statuses.create({ label: '后续状态' })
    const opportunity = services.opportunities.create({
      companyId: company.id,
      title: '测试岗位',
      statusId: first.id,
    })
    const initial = services.opportunities.statusFlow(opportunity.id)
    expect(initial.opportunity.id).toBe(opportunity.id)
    expect(initial.events).toEqual([
      expect.objectContaining({
        opportunityId: opportunity.id,
        statusId: first.id,
        statusLabel: '初始状态',
        occurredAt: opportunity.createdAt,
        kind: 'created',
      }),
    ])

    services.opportunities.update(opportunity.id, { title: '新岗位名称', statusId: second.id })
    services.opportunities.update(opportunity.id, { title: '再次修改' })
    const unchanged = services.opportunities.changeStatus(opportunity.id, second.id)
    expect(unchanged.statusId).toBe(second.id)
    expect(services.opportunities.statusFlow(opportunity.id).events).toHaveLength(2)

    services.opportunities.changeStatus(opportunity.id, first.id)
    services.statuses.update(first.id, { label: '初始状态已改名' })
    const flow = services.opportunities.statusFlow(opportunity.id)
    expect(flow.opportunity.statusLabel).toBe('初始状态已改名')
    expect(flow.events.map(({ statusLabel, kind }) => [statusLabel, kind])).toEqual([
      ['初始状态', 'created'],
      ['后续状态', 'changed'],
      ['初始状态', 'changed'],
    ])
    expect(flow.events.map(({ statusId }) => statusId)).toEqual([first.id, second.id, first.id])
    expect(new Set(flow.events.map(({ id }) => id)).size).toBe(3)
    expect(flow.events.map((event) => [event.occurredAt, event.id])).toEqual(
      [...flow.events]
        .sort((left, right) => left.occurredAt - right.occurredAt || left.id - right.id)
        .map((event) => [event.occurredAt, event.id]),
    )
    expect(() => services.opportunities.statusFlow(0)).toThrowError(AppServiceError)
    expect(() => services.opportunities.statusFlow(999999)).toThrowError(AppServiceError)
  })

  it('protects historically referenced statuses and clears events with the opportunity', () => {
    const company = services.companies.create({ name: '历史保护公司' })
    const first = services.statuses.create({ label: '历史专用状态' })
    const second = services.statuses.create({ label: '当前专用状态' })
    const opportunity = services.opportunities.create({
      companyId: company.id,
      title: '测试岗位',
      statusId: first.id,
    })
    services.opportunities.changeStatus(opportunity.id, second.id)
    expect(() => services.statuses.delete(first.id)).toThrowError(AppServiceError)
    try {
      services.statuses.delete(first.id)
    } catch (error) {
      expect((error as AppServiceError).code).toBe('STATUS_IN_USE')
    }
    services.opportunities.delete(opportunity.id)
    expect(
      database!.db
        .prepare('SELECT COUNT(*) AS count FROM opportunity_status_events WHERE opportunity_id = ?')
        .get(opportunity.id),
    ).toEqual({ count: 0 })
    services.statuses.delete(first.id)
    services.statuses.delete(second.id)
  })

  it('allows installed builds to delete unused built-in statuses but protects current and historical references', () => {
    const [historical, current, unused] = services.statuses.list()
    const company = services.companies.create({ name: '内置状态引用公司' })
    const opportunity = services.opportunities.create({
      companyId: company.id,
      title: '内置状态引用岗位',
      statusId: historical.id,
    })

    expect(() => services.statuses.delete(historical.id)).toThrowError(
      expect.objectContaining({ code: 'STATUS_IN_USE' }),
    )
    services.opportunities.changeStatus(opportunity.id, current.id)
    expect(() => services.statuses.delete(historical.id)).toThrowError(
      expect.objectContaining({ code: 'STATUS_IN_USE' }),
    )
    expect(() => services.statuses.delete(current.id)).toThrowError(
      expect.objectContaining({ code: 'STATUS_IN_USE' }),
    )

    services.statuses.delete(unused.id)
    expect(services.statuses.list().some((status) => status.id === unused.id)).toBe(false)
    services.opportunities.delete(opportunity.id)
    services.statuses.delete(historical.id)
    services.statuses.delete(current.id)
  })

  it('rolls back opportunity changes when a status event cannot be written', () => {
    const company = services.companies.create({ name: '原子写入公司' })
    const first = services.statuses.create({ label: '事务前' })
    const second = services.statuses.create({ label: '事务后' })
    const write = vi.spyOn(OpportunityStatusEventRepository.prototype, 'create')
    write.mockImplementationOnce(() => {
      throw new Error('event write failed')
    })
    expect(() =>
      services.opportunities.create({
        companyId: company.id,
        title: '失败创建',
        statusId: first.id,
      }),
    ).toThrow('event write failed')
    expect(
      services.opportunities.search({ page: 1, pageSize: 10, search: '失败创建' }).items,
    ).toHaveLength(0)

    const opportunity = services.opportunities.create({
      companyId: company.id,
      title: '已有岗位',
      statusId: first.id,
    })
    write.mockImplementationOnce(() => {
      throw new Error('event write failed')
    })
    expect(() => services.opportunities.update(opportunity.id, { statusId: second.id })).toThrow(
      'event write failed',
    )
    expect(services.opportunities.get(opportunity.id).statusId).toBe(first.id)
    expect(services.opportunities.statusFlow(opportunity.id).events).toHaveLength(1)
    write.mockRestore()
  })

  it('protects built-in data and logical references', () => {
    const status = services.statuses.list()[0]
    const industry = services.industries.list()[0]
    const company = services.companies.list()[0]
    expect(services.statuses.update(status.id, { label: '安装版可编辑状态' }).label).toBe(
      '安装版可编辑状态',
    )
    for (const action of [
      () => services.industries.update(industry.id, { name: '禁止' }),
      () => services.industries.delete(industry.id),
      () => services.companies.update(company.id, { name: '禁止' }),
      () => services.companies.delete(company.id),
    ]) {
      expect(action).toThrowError(AppServiceError)
      try {
        action()
      } catch (error) {
        expect((error as AppServiceError).code).toBe('BUILTIN_DATA')
        expect((error as AppServiceError).message).toBe('该数据为内置，无法删除/修改')
      }
    }
    expect(
      services.companies.update(company.id, { isFavorite: !company.isFavorite }).isFavorite,
    ).toBe(!company.isFavorite)

    const customIndustry = services.industries.create({
      parentId: services.industries.list().find((item) => item.parentId === null)!.id,
      name: '测试行业',
    })
    const customCompany = services.companies.create({
      name: '测试公司',
      industryIds: [customIndustry.id],
      aliases: ['简称'],
    })
    expect(
      (
        database!.db
          .prepare('SELECT builtin_key AS builtinKey FROM companies WHERE id = ?')
          .get(customCompany.id) as { builtinKey: string | null }
      ).builtinKey,
    ).toBeNull()
    expect(() => services.industries.delete(customIndustry.id)).toThrowError(AppServiceError)
    const opportunity = services.opportunities.create({
      companyId: customCompany.id,
      title: '测试岗位',
      statusId: status.id,
    })
    expect(() => services.companies.delete(customCompany.id)).toThrowError(AppServiceError)
    services.opportunities.delete(opportunity.id)
    services.companies.delete(customCompany.id)
    services.industries.delete(customIndustry.id)
  })

  it('creates the same custom-company defaults from quick and management inputs', () => {
    const quick = services.companies.create(parseCompany({ name: '快捷新增公司' }, false))
    const managed = services.companies.create(
      parseCompany(
        {
          name: '管理页新增公司',
          companyNature: null,
          industryIds: [],
          careerUrl: null,
          aliases: [],
          locations: [],
        },
        false,
      ),
    )
    const defaults = {
      isBuiltin: false,
      isFavorite: false,
      companyNature: null,
      industryIds: [],
      industryName: null,
      careerUrl: null,
      lastReadAt: null,
      aliases: [],
      locations: [],
    }
    for (const created of [quick, managed]) {
      expect(created).toMatchObject(defaults)
      expect(
        database!.db.prepare('SELECT builtin_key FROM companies WHERE id = ?').get(created.id),
      ).toEqual({ builtin_key: null })
    }
    expect(() => parseCompany({ name: '禁止指定内置属性', isBuiltin: true }, false)).toThrow()
    expect(() =>
      parseCompany({ name: '禁止指定内置标识', builtinKey: '伪造标识' }, false),
    ).toThrow()
  })

  it('supports status and industry CRUD and ordering', () => {
    const status = services.statuses.create({ label: '复试' })
    expect(() => services.statuses.update(status.id, {})).toThrowError(AppServiceError)
    expect(services.statuses.get(status.id).label).toBe('复试')
    expect(services.statuses.update(status.id, { label: '复试更新' }).label).toBe('复试更新')
    const statusOrder = services.statuses.list().map((item) => item.id)
    expect(
      services.statuses.reorder([status.id, ...statusOrder.filter((id) => id !== status.id)])[0].id,
    ).toBe(status.id)
    services.statuses.delete(status.id)
    expect(() => services.statuses.get(status.id)).toThrowError(AppServiceError)

    const industry = services.industries.create({
      parentId: services.industries.list().find((item) => item.parentId === null)!.id,
      name: '其他行业',
    })
    expect(services.industries.update(industry.id, { name: '其他行业更新' }).name).toBe(
      '其他行业更新',
    )
    services.industries.delete(industry.id)
    expect(() => services.industries.delete(industry.id)).toThrowError(AppServiceError)
  })

  it('allows full built-in CRUD under the development policy while keeping reference protection', () => {
    const developmentServices = createServices(unitOfWork, database!, files, true)
    const status = developmentServices.statuses.list()[0]
    const industries = developmentServices.industries.list()
    const companies = developmentServices.companies.list()
    const industry = industries.find(
      (item) =>
        item.parentId !== null &&
        companies.every((company) => !company.industryIds.includes(item.id)),
    )
    const company = developmentServices.companies.list()[0]

    expect(developmentServices.statuses.update(status.id, { label: '开发状态' }).label).toBe(
      '开发状态',
    )
    expect(industry).toBeDefined()
    expect(developmentServices.industries.update(industry!.id, { name: '开发行业' }).name).toBe(
      '开发行业',
    )
    expect(
      developmentServices.companies.update(company.id, { careerUrl: 'https://dev.example.com' })
        .careerUrl,
    ).toBe('https://dev.example.com')

    developmentServices.statuses.delete(status.id)
    developmentServices.industries.delete(industry!.id)
    developmentServices.companies.delete(company.id)
  })

  it('reports duplicate company creation and renaming with a stable code and preserves data', () => {
    const original = services.companies.create({ name: '已有公司', locations: ['上海'] })
    const other = services.companies.create({ name: '待改名公司', locations: ['北京'] })
    const companies = services.companies.list()
    expect(() =>
      services.companies.create({ name: '  已有公司  ', locations: ['重复公司不应留下的地点'] }),
    ).toThrow(expect.objectContaining({ code: 'COMPANY_EXISTS', cause: expect.any(Error) }))
    expect(() =>
      services.companies.update(other.id, {
        name: '  已有公司  ',
        locations: ['重复公司不应留下的地点'],
      }),
    ).toThrow(expect.objectContaining({ code: 'COMPANY_EXISTS', cause: expect.any(Error) }))
    expect(services.companies.list()).toEqual(companies)
    expect(services.companies.get(original.id)).toEqual(original)
    expect(services.companies.get(other.id)).toEqual(other)
    expect(
      services.companies.searchLocations({
        page: 1,
        pageSize: 100,
        prefix: '重复公司不应留下的地点',
      }).items,
    ).toEqual([])
  })

  it('manages company aliases internally and searches by alias', () => {
    const company = services.companies.create({ name: '别名公司', aliases: ['Alias One', '简称'] })
    const wildcardCompany = services.companies.create({ name: '百分%公司', aliases: ['下划_别名'] })
    expect(services.companies.list().map((item) => item.id)).toContain(company.id)
    expect(
      services.companies
        .search({ page: 1, pageSize: 10, keyword: '简称' })
        .items.map((item) => item.id),
    ).toContain(company.id)
    expect(
      services.companies
        .search({ page: 1, pageSize: 10, keyword: 'Alias One' })
        .items.map((item) => item.id),
    ).toContain(company.id)
    expect(services.companies.update(company.id, { aliases: ['新简称'] }).aliases).toEqual([
      '新简称',
    ])
    expect(
      services.companies
        .search({ page: 1, pageSize: 10, keyword: 'Alias One' })
        .items.map((item) => item.id),
    ).not.toContain(company.id)
    expect(
      services.companies
        .search({ page: 1, pageSize: 10, keyword: '%' })
        .items.map((item) => item.id),
    ).toEqual([wildcardCompany.id])
    expect(
      services.companies
        .search({ page: 1, pageSize: 10, keyword: '_' })
        .items.map((item) => item.id),
    ).toEqual([wildcardCompany.id])
    services.companies.delete(company.id)
    services.companies.delete(wildcardCompany.id)
  })

  it('paginates company and opportunity searches in SQLite with unchanged filters', () => {
    const industry = services.industries.create({
      parentId: services.industries.list().find((item) => item.parentId === null)!.id,
      name: '分页行业',
    })
    const companies = ['甲', '乙', '丙'].map((suffix) =>
      services.companies.create({
        name: `分页公司${suffix}`,
        aliases: [`分页别名${suffix}`],
        industryIds: suffix === '丙' ? [] : [industry.id],
      }),
    )
    const firstCompanyPage = services.companies.search({
      page: 1,
      pageSize: 2,
      keyword: '分页公司',
    })
    const secondCompanyPage = services.companies.search({
      page: 2,
      pageSize: 2,
      keyword: '分页公司',
    })
    expect(firstCompanyPage).toMatchObject({ page: 1, pageSize: 2, total: 3 })
    expect(firstCompanyPage.items).toHaveLength(2)
    expect(secondCompanyPage).toMatchObject({ page: 2, pageSize: 2, total: 3 })
    expect(secondCompanyPage.items).toHaveLength(1)
    expect(
      services.companies.search({ page: 1, pageSize: 10, industryId: industry.id }).items,
    ).toEqual(expect.arrayContaining(companies.slice(0, 2)))

    const status = services.statuses.list()[0]
    for (const title of ['分页岗位一', '分页岗位二', '分页岗位三']) {
      services.opportunities.create({ companyId: companies[0].id, title, statusId: status.id })
    }
    const firstOpportunityPage = services.opportunities.search({
      page: 1,
      pageSize: 2,
      search: '分页岗位',
      statusId: status.id,
      companyId: companies[0].id,
    })
    const secondOpportunityPage = services.opportunities.search({
      page: 2,
      pageSize: 2,
      search: '分页岗位',
      statusId: status.id,
      companyId: companies[0].id,
    })
    expect(firstOpportunityPage).toMatchObject({ page: 1, pageSize: 2, total: 3 })
    expect(firstOpportunityPage.items).toHaveLength(2)
    expect(secondOpportunityPage).toMatchObject({ page: 2, pageSize: 2, total: 3 })
    expect(secondOpportunityPage.items).toHaveLength(1)
    expect(() => services.opportunities.search({ page: 1, pageSize: 101 })).toThrowError(
      AppServiceError,
    )
    expect(() =>
      services.companies.search({ page: Number.MAX_SAFE_INTEGER, pageSize: 100 }),
    ).toThrowError(AppServiceError)
  })

  it('manages company industries through a many-to-many relation', () => {
    const firstIndustry = services.industries.create({
      parentId: services.industries.list().find((item) => item.parentId === null)!.id,
      name: '多行业一',
    })
    const secondIndustry = services.industries.create({
      parentId: services.industries.list().find((item) => item.parentId === null)!.id,
      name: '多行业二',
    })
    const company = services.companies.create({
      name: '多行业公司',
      industryIds: [secondIndustry.id, firstIndustry.id],
    })

    expect(company.industryIds).toEqual([firstIndustry.id, secondIndustry.id])
    expect(company.industryName).toBe(
      `${services.industries.get(firstIndustry.parentId!).name} / 多行业一, ${services.industries.get(secondIndustry.parentId!).name} / 多行业二`,
    )
    expect(services.companies.search({ page: 1, pageSize: 10, keyword: '多行业一' }).items).toEqual(
      [],
    )
    expect(services.companies.search({ page: 1, pageSize: 10, keyword: '多行业二' }).items).toEqual(
      [],
    )
    expect(
      (
        database!.db
          .prepare('SELECT COUNT(*) AS count FROM company_industries WHERE company_id = ?')
          .get(company.id) as { count: number }
      ).count,
    ).toBe(2)

    const updated = services.companies.update(company.id, { industryIds: [secondIndustry.id] })
    expect(updated.industryIds).toEqual([secondIndustry.id])
    expect(() => services.industries.delete(secondIndustry.id)).toThrowError(AppServiceError)

    services.companies.update(company.id, { industryIds: [] })
    expect(services.companies.get(company.id).industryIds).toEqual([])
    services.industries.delete(firstIndustry.id)
    services.industries.delete(secondIndustry.id)
    services.companies.delete(company.id)
    expect(
      (
        database!.db
          .prepare('SELECT COUNT(*) AS count FROM company_industries WHERE company_id = ?')
          .get(company.id) as { count: number }
      ).count,
    ).toBe(0)
  })

  it('records the last company career-site read time', () => {
    const company = services.companies.list()[0]
    expect(company.lastReadAt).toBeNull()
    const updated = services.companies.markRead(company.id)
    expect(updated.lastReadAt).toEqual(expect.any(Number))
  })

  it('sorts companies by favorite first and then by name', () => {
    const first = services.companies.create({ name: '排序A' })
    const second = services.companies.create({ name: '排序B' })
    services.companies.update(second.id, { isFavorite: true })

    const customCompanies = () =>
      services.companies
        .list()
        .filter((company) => company.id === first.id || company.id === second.id)
    expect(customCompanies().map((company) => company.name)).toEqual(['排序B', '排序A'])

    services.companies.update(second.id, { isFavorite: false })
    expect(customCompanies().map((company) => company.name)).toEqual(['排序A', '排序B'])
    services.companies.delete(first.id)
    services.companies.delete(second.id)
  })

  it('imports UUID-named resumes and protects referenced files', () => {
    const source = path.join(root, 'candidate.pdf')
    fs.writeFileSync(source, 'resume-content')
    const resume = services.resumes.importFromPath(source, '技术简历')
    const secondSource = path.join(root, 'candidate-second.pdf')
    fs.writeFileSync(secondSource, 'second-resume-content')
    const secondResume = services.resumes.importFromPath(secondSource, '产品简历')
    expect(resume.relativePath).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.pdf$/i,
    )
    expect(resume.sizeBytes).toBe(Buffer.byteLength('resume-content'))
    expect(resume.sha256).toBe('a23c40904f52de14582323aa1eef0c66fe8e744aa1ab25397b5585e97ad54d2f')
    expect(resume.sortOrder).toBe(0)
    expect(secondResume.sortOrder).toBe(1)
    expect(services.resumes.reorder([secondResume.id, resume.id])[0].id).toBe(secondResume.id)
    expect(fs.readFileSync(services.resumes.getPath(resume.id), 'utf8')).toBe('resume-content')
    const company = services.companies.create({ name: '简历公司' })
    const opportunity = services.opportunities.create({
      companyId: company.id,
      title: '岗位',
      statusId: services.statuses.list()[0].id,
      resumeVersionId: resume.id,
    })
    expect(() => services.resumes.delete(resume.id)).toThrowError(AppServiceError)
    services.opportunities.delete(opportunity.id)
    services.resumes.delete(resume.id)
    services.resumes.delete(secondResume.id)
    expect(() => services.resumes.get(resume.id)).toThrowError(AppServiceError)
    expect(() => services.resumes.delete(0)).toThrowError(AppServiceError)
    try {
      services.resumes.delete(0)
    } catch (error) {
      expect((error as AppServiceError).code).toBe('VALIDATION_ERROR')
    }
  })

  it('supports opportunity, calendar, and reminder CRUD', () => {
    const company = services.companies.create({ name: '链路公司', aliases: ['链路'] })
    const status = services.statuses.list()[0]
    const opportunity = services.opportunities.create({
      companyId: company.id,
      title: '后端工程师',
      statusId: status.id,
      location: '上海',
    })
    expect(
      services.opportunities
        .search({ page: 1, pageSize: 10, search: '链路' })
        .items.map((item) => item.id),
    ).toContain(opportunity.id)
    expect(services.opportunities.update(opportunity.id, { title: '前端%工程师' }).title).toBe(
      '前端%工程师',
    )
    const ordinaryOpportunity = services.opportunities.create({
      companyId: company.id,
      title: '普通岗位',
      statusId: status.id,
    })
    expect(
      services.opportunities
        .search({ page: 1, pageSize: 10, search: '%' })
        .items.map((item) => item.id),
    ).toEqual([opportunity.id])
    const startAt = Date.now() - 10 * 60 * 1000
    const event = services.calendar.create({
      opportunityId: opportunity.id,
      title: '面试',
      eventType: '面试',
      startAt,
      endAt: startAt + 60 * 60 * 1000,
      timezone: 'Asia/Shanghai',
      reminderMinutes: 5,
    })
    expect(services.calendar.get(event.id).companyName).toBe('链路公司')
    expect(services.calendar.get(event.id).eventType).toBe('面试')
    expect(
      services.calendar
        .list({ startAt: startAt - 1, endAt: startAt + 60 * 60 * 1000 + 1 })
        .map((item) => item.id),
    ).toContain(event.id)
    const pointEvent = services.calendar.create({
      title: '时间点',
      eventType: '提醒',
      startAt,
      endAt: startAt,
      timezone: 'Asia/Shanghai',
    })
    expect(
      services.calendar.list({ startAt: startAt - 1, endAt: startAt + 1 }).map((item) => item.id),
    ).toContain(pointEvent.id)
    const allDayEvent = services.calendar.create({
      title: '全天日程',
      eventType: '提醒',
      isAllDay: true,
      timezone: 'Asia/Shanghai',
      startAt: Date.UTC(2026, 8, 7, 6),
      endAt: Date.UTC(2026, 8, 9, 6),
    })
    expect(allDayEvent.startAt).toBe(Date.UTC(2026, 8, 6, 16))
    expect(allDayEvent.endAt).toBe(Date.UTC(2026, 8, 8, 16))
    expect(() =>
      services.calendar.create({
        title: '无效全天',
        eventType: '其他',
        isAllDay: true,
        timezone: 'Asia/Shanghai',
        startAt,
        endAt: startAt,
      }),
    ).toThrowError(AppServiceError)
    expect(() =>
      services.calendar.create({
        title: '无效时区',
        eventType: '其他',
        timezone: 'Not/A_Timezone',
        startAt,
        endAt: startAt,
      }),
    ).toThrowError(AppServiceError)
    expect(services.calendar.get(event.id).isCompleted).toBe(false)
    expect(services.calendar.get(pointEvent.id).isCompleted).toBe(true)
    const due = services.reminders.listDue(Date.now())
    expect(due.map((item) => item.eventId)).toContain(event.id)
    services.reminders.markSent(event.id, due.find((item) => item.eventId === event.id)!.reminderAt)
    expect(services.reminders.listDue(Date.now()).map((item) => item.eventId)).not.toContain(
      event.id,
    )
    services.calendar.delete(event.id)
    services.calendar.delete(pointEvent.id)
    services.calendar.delete(allDayEvent.id)
    services.opportunities.delete(opportunity.id)
    services.opportunities.delete(ordinaryOpportunity.id)
    services.companies.delete(company.id)
  })

  it('derives calendar completion from the end time and skips reminders for ended events', () => {
    const now = Date.now()
    const past = services.calendar.create({
      title: '已结束面试',
      eventType: '面试',
      startAt: now - 120_000,
      endAt: now - 60_000,
      reminderMinutes: 5,
    })
    expect(past.isCompleted).toBe(true)
    expect(services.reminders.listDue(now).map((item) => item.eventId)).not.toContain(past.id)

    const upcoming = services.calendar.update(past.id, {
      startAt: now + 60_000,
      endAt: now + 120_000,
      eventType: '自定义类型',
    })
    expect(upcoming.isCompleted).toBe(false)
    expect(upcoming.eventType).toBe('自定义类型')
    expect(
      (
        database!.db
          .prepare('SELECT event_type FROM calendar_events WHERE id = ?')
          .get(past.id) as {
          event_type: string
        }
      ).event_type,
    ).toBe('自定义类型')
    expect(services.calendar.list({ startAt: now, endAt: now + 180_000 })[0].isCompleted).toBe(
      false,
    )
    expect(services.reminders.listDue(now).map((item) => item.eventId)).toContain(past.id)

    expect(
      services.calendar.update(past.id, { startAt: now - 120_000, endAt: now - 60_000 })
        .isCompleted,
    ).toBe(true)
    expect(services.reminders.listDue(now).map((item) => item.eventId)).not.toContain(past.id)
  })
})
