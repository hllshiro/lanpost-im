import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema'
import { ensureNwtMessageColumn, ensurePeerMacColumn, migratePeerKeys } from './peer-keys'
import { backfillPrivateInboundPayloads } from './private-inbound'

export interface OpenDatabaseOptions {
  busyTimeout?: number
}

class NewerSchemaError extends Error {}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readExistingVersion(file: string): number | null {
  if (file === ':memory:' || !existsSync(file)) {
    return null
  }
  let probe: DatabaseSync | null = null
  try {
    probe = new DatabaseSync(file, { readOnly: true })
    const row = probe.prepare('PRAGMA user_version').get() as { user_version: number }
    return row.user_version
  } catch {
    return null
  } finally {
    probe?.close()
  }
}

// 旧版本里文件消息的状态可能停在发送中：按文件任务的实际结果补正
export function repairFileMessageStatuses(db: DatabaseSync): void {
  db.exec(
    `UPDATE messages SET status = 'sent'
     WHERE kind = 'file' AND direction = 'out' AND status IN ('sending', 'waiting')
       AND EXISTS (SELECT 1 FROM file_tasks WHERE file_tasks.message_id = messages.id AND state = 'done')`
  )
  db.exec(
    `UPDATE messages SET status = 'failed'
     WHERE kind = 'file' AND direction = 'out' AND status IN ('sending', 'waiting')
       AND EXISTS (
         SELECT 1 FROM file_tasks
         WHERE file_tasks.message_id = messages.id AND state IN ('failed', 'rejected', 'canceled')
       )`
  )
}

export function migrate(db: DatabaseSync): void {
  const before = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  db.exec('BEGIN')
  try {
    db.exec(SCHEMA_SQL)
    // 老库没有 nwt_id 列，先补列补索引再迁移联系人键
    ensureNwtMessageColumn(db)
    ensurePeerMacColumn(db)
    if (before < 5) {
      migratePeerKeys(db)
    }
    if (before < 8) {
      backfillPrivateInboundPayloads(db)
    }
    repairFileMessageStatuses(db)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // 保留原始错误，回滚失败只说明事务没有建立。
    }
    throw error
  }
}

export function openDatabase(file: string, options: OpenDatabaseOptions = {}): DatabaseSync {
  if (file !== ':memory:') {
    mkdirSync(dirname(file), { recursive: true })
  }

  const existing = readExistingVersion(file)
  if (existing !== null && existing > SCHEMA_VERSION) {
    throw new NewerSchemaError(`数据库由更新版本创建，无法打开 (${file})`)
  }

  let db: DatabaseSync
  try {
    db = new DatabaseSync(file)
  } catch (error) {
    throw new Error(`打开数据库失败 (${file}): ${messageOf(error)}`, { cause: error })
  }

  try {
    db.exec(`PRAGMA busy_timeout = ${options.busyTimeout ?? 5000}`)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA foreign_keys = ON')

    const row = db.prepare('PRAGMA user_version').get() as { user_version: number }
    if (row.user_version > SCHEMA_VERSION) {
      throw new NewerSchemaError(`数据库由更新版本创建，无法打开 (${file})`)
    }
    if (row.user_version < SCHEMA_VERSION) {
      migrate(db)
    }
    return db
  } catch (error) {
    try {
      db.close()
    } catch {
      // 保留原始错误。
    }
    if (error instanceof NewerSchemaError) {
      throw error
    }
    throw new Error(`打开数据库失败 (${file}): ${messageOf(error)}`, { cause: error })
  }
}
