import type { DatabaseSync } from 'node:sqlite'

interface LegacyPrivateMessage {
  meta: string
  created_at: number
  peer_key: string | null
  user: string | null
}

export function backfillPrivateInboundPayloads(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(conversations)').all() as unknown as Array<{
    name: string
  }>
  if (!columns.some((column) => column.name === 'peer_key')) return
  const rows = db
    .prepare(
      `SELECT m.meta, m.created_at, c.peer_key, peers.user
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN peers ON peers.key = c.peer_key
       WHERE m.direction = 'in' AND m.meta LIKE '%"source"%'`
    )
    .all() as unknown as LegacyPrivateMessage[]
  const insert = db.prepare(
    `INSERT OR IGNORE INTO private_inbound_payloads (sender_id, payload_id, created_at)
     VALUES (?, ?, ?)`
  )
  for (const row of rows) {
    const meta: unknown = JSON.parse(row.meta)
    if (typeof meta !== 'object' || meta === null) continue
    const record = meta as Record<string, unknown>
    if (record.source !== 'private') continue
    const payloadId = record.nwtPayloadId
    if (typeof payloadId !== 'string' || payloadId === '') continue
    const senderId = row.user !== null && row.user !== '' ? row.user : row.peer_key
    if (senderId === null || senderId === '') continue
    insert.run(senderId, payloadId, row.created_at)
  }
}
