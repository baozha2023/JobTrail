import { JobDiscoveryService } from './discovery/service'
import { DiscoveryRepository } from './discovery/repository'
import { ExamService } from './services/exam-service'
import { ExamRepository } from './repositories/exam-repository'
import { DEFAULT_CONFIG, type AppPaths, type ConfigService } from './config'
import { DatabaseManager } from './database'
import { FileStorageService } from './file-storage'
import { CalendarEventRepository } from './repositories/calendar-event-repository'
import { CompanyCatalogRepository } from './repositories/company-catalog-repository'
import { CompanyRepository } from './repositories/company-repository'
import { CompanyLocationRepository } from './repositories/company-location-repository'
import { IndustryRepository } from './repositories/industry-repository'
import { OpportunityRepository } from './repositories/opportunity-repository'
import { OpportunityStatusEventRepository } from './repositories/opportunity-status-event-repository'
import { ResumeRepository } from './repositories/resume-repository'
import { StatusRepository } from './repositories/status-repository'
import { CalendarEventService } from './services/calendar-event-service'
import { CalendarReminderService } from './services/calendar-reminder-service'
import { CompanyCatalogService } from './services/company-catalog-service'
import { CompanyService } from './services/company-service'
import { IndustryService } from './services/industry-service'
import { OpportunityService } from './services/opportunity-service'
import { ResumeService } from './services/resume-service'
import { StatusService } from './services/status-service'
import { UnitOfWork } from './services/unit-of-work'
import { WebRetrievalService } from './services/web-retrieval-service'
import { isUpdateFrozen } from './update-freeze'

export interface Services {
  discovery: JobDiscoveryService
  statuses: StatusService
  industries: IndustryService
  companies: CompanyService
  companyCatalog: CompanyCatalogService
  resumes: ResumeService
  opportunities: OpportunityService
  calendar: CalendarEventService
  reminders: CalendarReminderService
  exams: ExamService
  web: WebRetrievalService
}

export function createServiceContainer(
  paths: AppPaths,
  allowBuiltinEdit: boolean,
  { config, recoverDeletes = true }: { config?: ConfigService; recoverDeletes?: boolean } = {},
): {
  database: DatabaseManager
  unitOfWork: UnitOfWork
  services: Services
} {
  const database = new DatabaseManager(paths)
  try {
    const files = new FileStorageService(paths)
    if (recoverDeletes && !isUpdateFrozen(paths.root)) files.recoverPendingDeletes(database.db)
    const unitOfWork = new UnitOfWork(database.db, paths.root)
    return {
      database,
      unitOfWork,
      services: createServices(
        unitOfWork,
        database,
        files,
        allowBuiltinEdit,
        config && (() => config.get().companyReadValidityMonths),
      ),
    }
  } catch (error) {
    database.close()
    throw error
  }
}

export function createServices(
  unitOfWork: UnitOfWork,
  database: DatabaseManager,
  files: FileStorageService,
  allowBuiltinEdit: boolean,
  getReadValidityMonths: () => number = () => DEFAULT_CONFIG.companyReadValidityMonths,
): Services {
  const statusRepository = new StatusRepository(database.db)
  const industryRepository = new IndustryRepository(database.db)
  const companyLocations = new CompanyLocationRepository(database.db)
  const companyRepository = new CompanyRepository(database.db, companyLocations)
  const companyCatalogRepository = new CompanyCatalogRepository(database.db, companyLocations)
  const resumeRepository = new ResumeRepository(database.db)
  const opportunityRepository = new OpportunityRepository(database.db)
  const opportunityStatusEvents = new OpportunityStatusEventRepository(database.db)
  const calendarRepository = new CalendarEventRepository(database.db)
  const services = {
    statuses: new StatusService(unitOfWork, statusRepository),
    industries: new IndustryService(unitOfWork, industryRepository, allowBuiltinEdit),
    companies: new CompanyService(
      unitOfWork,
      companyRepository,
      industryRepository,
      allowBuiltinEdit,
      getReadValidityMonths,
    ),
    companyCatalog: new CompanyCatalogService(
      unitOfWork,
      companyCatalogRepository,
      industryRepository,
    ),
    resumes: new ResumeService(unitOfWork, resumeRepository, files),
    opportunities: new OpportunityService(
      unitOfWork,
      opportunityRepository,
      opportunityStatusEvents,
      companyRepository,
      statusRepository,
      resumeRepository,
    ),
    calendar: new CalendarEventService(unitOfWork, calendarRepository, opportunityRepository),
    reminders: new CalendarReminderService(unitOfWork, calendarRepository),
    exams: new ExamService(unitOfWork, new ExamRepository(database.db)),
    web: new WebRetrievalService(),
  }
  return {
    ...services,
    discovery: new JobDiscoveryService(
      new DiscoveryRepository(database.db),
      unitOfWork,
      services.companies,
      services.opportunities,
    ),
  }
}
