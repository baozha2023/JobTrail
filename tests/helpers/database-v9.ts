import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { DATABASE_MIGRATIONS, validateDatabaseVersion } from '../../src/main/persistence-migrations'

// Always start from a copy of the frozen chat fixture, never relabel a current database.
export function copyV9Database(file: string): InstanceType<typeof Database> {
  fs.copyFileSync(path.resolve('tests/fixtures/v2/data/zhiji.db'), file, fs.constants.COPYFILE_EXCL)
  const db = new Database(file)
  try {
    for (const step of DATABASE_MIGRATIONS.filter(({ from, to }) => from >= 2 && to <= 9)) {
      step.apply(db)
      db.pragma(`user_version = ${step.to}`)
    }
    validateDatabaseVersion(db, 9)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
