import type {
  Company,
  CompanySummary,
  CompanyLocationQuery,
  CompanyQuery,
  CreateCompanyInput,
  PageResult,
  UpdateCompanyInput,
} from '../../shared/types'
import { CompanyRepository } from '../repositories/company-repository'
import { IndustryRepository } from '../repositories/industry-repository'
import {
  AppServiceError,
  assertNonEmptyUpdate,
  assertPageQuery,
  assertPositiveId,
  nullableText,
  uniqueError,
} from './errors'
import type { UnitOfWork } from './unit-of-work'
import { companyLocationPrefix, companyLocationsInput } from './company-location-input'
import { companyNatureInput, companyNaturesInput } from './company-nature-input'

const builtinMessage = '该数据为内置，无法删除/修改'

function normalizeAliases(value: string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined
  const normalized = [
    ...new Set(value.map((item) => item.trim()).filter((item) => item.length > 0)),
  ]
  return normalized
}

function normalizeIndustryIds(value: number[]): number[] {
  return [...new Set(value)]
}

export class CompanyService {
  constructor(
    private readonly unitOfWork: UnitOfWork,
    private readonly repository: CompanyRepository,
    private readonly industries: IndustryRepository,
    private readonly allowBuiltinEdit: boolean,
    private readonly getReadValidityMonths: () => number,
  ) {}

  listNatures() {
    return this.repository.listNatures()
  }

  private validateNature(value: unknown) {
    const nature = companyNatureInput(value)
    if (nature !== null && !this.repository.hasNature(nature))
      throw new AppServiceError('VALIDATION_ERROR', '企业性质不存在')
    return nature
  }

  search(query: CompanyQuery): PageResult<Company> {
    assertPageQuery(query)
    if (query.onlyRead !== undefined && typeof query.onlyRead !== 'boolean')
      throw new AppServiceError('VALIDATION_ERROR', '仅已读格式无效')
    if (query.onlyFavorite !== undefined && typeof query.onlyFavorite !== 'boolean')
      throw new AppServiceError('VALIDATION_ERROR', '仅已收藏格式无效')
    const companyNatures =
      query.companyNatures === undefined ? undefined : companyNaturesInput(query.companyNatures)
    companyNatures?.forEach((value) => this.validateNature(value))
    if (query.industryId !== null && query.industryId !== undefined) {
      assertPositiveId(query.industryId, '行业分类 ID')
      if (!this.industries.get(query.industryId))
        throw new AppServiceError('NOT_FOUND', '行业分类不存在')
    }
    const result = this.repository.search(
      {
        ...query,
        companyNatures,
        keyword: query.keyword?.trim(),
        locations:
          query.locations === undefined ? undefined : companyLocationsInput(query.locations),
      },
      query.onlyRead ? { months: this.getReadValidityMonths(), now: Date.now() } : null,
    )
    return {
      items: result.items,
      total: result.total,
      page: query.page,
      pageSize: query.pageSize,
    }
  }
  searchLocations(query: CompanyLocationQuery): PageResult<string> {
    assertPageQuery(query)
    return this.repository.searchLocations({
      ...query,
      prefix: query.prefix === undefined ? undefined : companyLocationPrefix(query.prefix),
    })
  }
  list(): CompanySummary[] {
    return this.repository.mapSummaries(this.repository.list())
  }
  get(id: number): Company {
    assertPositiveId(id, '公司 ID')
    const row = this.repository.get(id)
    if (!row) throw new AppServiceError('NOT_FOUND', '公司不存在')
    return this.repository.map(row)
  }
  markRead(id: number): Company {
    return this.unitOfWork.run(() => {
      const current = this.get(id)
      if (this.repository.markRead(current.id, Date.now()) === 0)
        throw new AppServiceError('NOT_FOUND', '公司不存在')
      return this.get(id)
    })
  }
  create(input: CreateCompanyInput): Company {
    try {
      return this.unitOfWork.run(() => {
        const name = input.name.trim()
        if (!name) throw new AppServiceError('VALIDATION_ERROR', '公司名称不能为空')
        const industryIds = normalizeIndustryIds(input.industryIds ?? [])
        this.validateIndustries(industryIds)
        const aliases = normalizeAliases(input.aliases) ?? []
        const id = this.repository.create(
          {
            name,
            companyNature: this.validateNature(
              input.companyNature === undefined ? null : input.companyNature,
            ),
            industryIds,
            careerUrl: nullableText(input.careerUrl),
            aliases,
            locations: companyLocationsInput(input.locations === undefined ? [] : input.locations),
          },
          Date.now(),
        )
        return this.get(id)
      })
    } catch (error) {
      if (uniqueError(error))
        throw new AppServiceError('COMPANY_EXISTS', '公司名称已存在', undefined, { cause: error })
      throw error
    }
  }
  update(id: number, input: UpdateCompanyInput): Company {
    try {
      return this.unitOfWork.run(() => {
        assertNonEmptyUpdate(input, '公司')
        const current = this.get(id)
        const changesCompanyData =
          input.companyNature !== undefined ||
          input.locations !== undefined ||
          input.name !== undefined ||
          input.industryIds !== undefined ||
          input.careerUrl !== undefined ||
          input.aliases !== undefined
        if (current.isBuiltin && changesCompanyData && !this.allowBuiltinEdit)
          throw new AppServiceError('BUILTIN_DATA', builtinMessage)
        const name = input.name === undefined ? current.name : input.name.trim()
        if (!name) throw new AppServiceError('VALIDATION_ERROR', '公司名称不能为空')
        const industryIds =
          input.industryIds === undefined
            ? current.industryIds
            : normalizeIndustryIds(input.industryIds)
        if (current.isBuiltin && industryIds.length === 0)
          throw new AppServiceError('VALIDATION_ERROR', '内置公司至少关联一个二级行业')
        this.validateIndustries(industryIds)
        const aliases = input.aliases === undefined ? undefined : normalizeAliases(input.aliases)
        this.repository.update(
          id,
          {
            name,
            companyNature:
              input.companyNature === undefined
                ? current.companyNature
                : this.validateNature(input.companyNature),
            ...(input.locations === undefined
              ? {}
              : { locations: companyLocationsInput(input.locations) }),
            industryIds,
            careerUrl:
              input.careerUrl === undefined ? current.careerUrl : nullableText(input.careerUrl),
            ...(aliases === undefined ? {} : { aliases }),
            isFavorite: input.isFavorite === undefined ? current.isFavorite : input.isFavorite,
          },
          Date.now(),
        )
        return this.get(id)
      })
    } catch (error) {
      if (uniqueError(error))
        throw new AppServiceError('COMPANY_EXISTS', '公司名称已存在', undefined, { cause: error })
      throw error
    }
  }
  delete(id: number): void {
    this.unitOfWork.run(() => {
      const current = this.get(id)
      if (current.isBuiltin && !this.allowBuiltinEdit)
        throw new AppServiceError('BUILTIN_DATA', builtinMessage)
      const used = this.repository.countUsage(id)
      if (used > 0)
        throw new AppServiceError('COMPANY_IN_USE', '当前公司正在被求职记录使用，不能删除', {
          count: used,
        })
      if (this.repository.delete(id) === 0) throw new AppServiceError('NOT_FOUND', '公司不存在')
    })
  }

  private validateIndustries(industryIds: number[]): void {
    industryIds.forEach((industryId) => {
      assertPositiveId(industryId, '行业分类 ID')
      const industry = this.industries.get(industryId)
      if (!industry || industry.parent_id === null)
        throw new AppServiceError('VALIDATION_ERROR', '公司只能关联二级行业')
    })
  }
}
