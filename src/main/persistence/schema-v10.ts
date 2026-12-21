import type Database from 'better-sqlite3'
import { SCHEMA_V9 } from './schema-v9'

export const SCHEMA_V10 = SCHEMA_V9

interface CheckpointRow {
  rowid: number
  type: string | null
  checkpoint: Buffer | null
}

export function migrateV9ToV10(db: InstanceType<typeof Database>): void {
  if (
    !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'checkpoints'").get()
  )
    return

  // v9 uses LangGraph's JSON serializer. Edit the two protocol-dependent channels
  // without reviving or rewriting the saved messages and interrupt payloads.
  const read = db.prepare(
    'SELECT rowid, type, checkpoint FROM checkpoints WHERE rowid > ? ORDER BY rowid LIMIT 128',
  )
  const update = db.prepare('UPDATE checkpoints SET checkpoint = ? WHERE rowid = ?')
  let cursor = 0
  for (;;) {
    const rows = read.all(cursor) as CheckpointRow[]
    if (!rows.length) break
    for (const row of rows) {
      cursor = row.rowid
      if (row.type !== 'json' || !row.checkpoint) throw new Error('Invalid v9 checkpoint encoding')
      const payload = JSON.parse(row.checkpoint.toString('utf8')) as {
        channel_values?: Record<string, unknown>
      } | null
      const channels = payload?.channel_values
      if (!channels || typeof channels !== 'object' || Array.isArray(channels))
        throw new Error('Invalid v9 checkpoint channels')

      if (channels.contextBaseline == null && channels.contextDisplay == null) continue
      if ('contextBaseline' in channels) channels.contextBaseline = null
      if ('contextDisplay' in channels) channels.contextDisplay = null
      update.run(Buffer.from(JSON.stringify(payload)), row.rowid)
    }
  }

  const contextWrites = "channel IN ('contextBaseline', 'contextDisplay')"
  if (
    db.prepare(`SELECT 1 FROM writes WHERE ${contextWrites} AND type IS NOT 'json' LIMIT 1`).get()
  )
    throw new Error('Invalid v9 checkpoint context write encoding')
  db.prepare(`UPDATE writes SET value = ? WHERE ${contextWrites}`).run(Buffer.from('null'))
}
