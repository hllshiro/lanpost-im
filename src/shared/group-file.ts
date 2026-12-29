export type GroupFileMemberState = 'pending' | 'transferring' | 'done' | 'failed'

export interface GroupFileMemberResult {
  key: string
  userId: string
  name: string
  ip: string
  state: GroupFileMemberState
  received: number
  error: string
  updatedAt: number
}

export interface GroupFileMemberCandidate {
  userId: string
  name: string
  ip?: string
}

export interface GroupFileConnection {
  remoteUserId: string
  remoteIp: string
}

export interface GroupFileMemberUpdate {
  key: string
  userId: string
  name: string
  ip: string
  state: GroupFileMemberState
  received?: number
  error?: string
  at?: number
}

export interface GroupFileMessageState {
  status: string
  meta: string
}

export function normalizeGroupFileIp(value: string): string {
  const trimmed = value.trim()
  const normalized = trimmed.startsWith('::ffff:') ? trimmed.slice('::ffff:'.length) : trimmed
  const bracketed = normalized.startsWith('[') && normalized.endsWith(']')
  return bracketed ? normalized.slice(1, -1) : normalized
}

export function groupFileMemberKey(userId: string, ip: string): string {
  const normalizedUserId = userId.trim()
  if (normalizedUserId !== '') return `user:${normalizedUserId}`
  return `ip:${normalizeGroupFileIp(ip)}`
}

export function resolveGroupFileMember(
  candidates: GroupFileMemberCandidate[],
  connection: GroupFileConnection
): { key: string; userId: string; name: string; ip: string } {
  const remoteUserId = connection.remoteUserId.trim()
  const remoteIp = normalizeGroupFileIp(connection.remoteIp)
  if (remoteUserId !== '') {
    const matched =
      candidates.find((candidate) => candidate.userId === remoteUserId) ??
      candidates.find(
        (candidate) => candidate.userId !== '' && candidate.userId.startsWith(remoteUserId)
      )
    if (matched !== undefined) {
      return {
        key: groupFileMemberKey(matched.userId, remoteIp),
        userId: matched.userId,
        name: matched.name,
        ip: remoteIp
      }
    }
  }
  if (remoteIp !== '') {
    const byIp = candidates.find(
      (candidate) => candidate.ip !== undefined && normalizeGroupFileIp(candidate.ip) === remoteIp
    )
    if (byIp !== undefined) {
      return {
        key: groupFileMemberKey(byIp.userId, remoteIp),
        userId: byIp.userId,
        name: byIp.name,
        ip: remoteIp
      }
    }
  }
  if (remoteUserId !== '' && remoteIp !== '') {
    return { key: `ip:${remoteIp}`, userId: remoteUserId, name: remoteIp, ip: remoteIp }
  }
  if (remoteUserId !== '') {
    return { key: `user:${remoteUserId}`, userId: remoteUserId, name: remoteUserId, ip: '' }
  }
  return {
    key: `ip:${remoteIp}`,
    userId: '',
    name: remoteIp === '' ? '未知成员' : remoteIp,
    ip: remoteIp
  }
}

export function initialGroupFileMemberResults(
  targets: GroupFileMemberCandidate[],
  at: number
): GroupFileMemberResult[] {
  const results: GroupFileMemberResult[] = []
  const seen = new Set<string>()
  for (const target of targets) {
    const ip = normalizeGroupFileIp(target.ip ?? '')
    const key = groupFileMemberKey(target.userId, ip)
    if (seen.has(key)) continue
    seen.add(key)
    results.push({
      key,
      userId: target.userId,
      name: target.name,
      ip,
      state: 'pending',
      received: 0,
      error: '',
      updatedAt: at
    })
  }
  return results
}

function parseMetaRecord(meta: string): Record<string, unknown> {
  if (meta.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(meta)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return parsed as Record<string, unknown>
  } catch {
    return {}
  }
}

function parseMemberState(value: unknown): GroupFileMemberState {
  if (value === 'transferring' || value === 'done' || value === 'failed') return value
  return 'pending'
}

function parseMemberResults(value: unknown): GroupFileMemberResult[] {
  if (!Array.isArray(value)) return []
  const results: GroupFileMemberResult[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    if (typeof record.key !== 'string' || record.key === '') continue
    const state = parseMemberState(record.state)
    results.push({
      key: record.key,
      userId: typeof record.userId === 'string' ? record.userId : '',
      name: typeof record.name === 'string' ? record.name : '',
      ip: typeof record.ip === 'string' ? record.ip : '',
      state,
      received:
        typeof record.received === 'number' && Number.isFinite(record.received)
          ? record.received
          : 0,
      error: typeof record.error === 'string' ? record.error : '',
      updatedAt:
        typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
          ? record.updatedAt
          : 0
    })
  }
  return results
}

export function groupFileMemberResults(meta: string): GroupFileMemberResult[] {
  return parseMemberResults(parseMetaRecord(meta).memberResults)
}

export function applyGroupFileMemberUpdate(meta: string, update: GroupFileMemberUpdate): string {
  const record = parseMetaRecord(meta)
  const results = parseMemberResults(record.memberResults)
  const index = results.findIndex((result) => result.key === update.key)
  const existing = index >= 0 ? results[index] : undefined
  if (existing !== undefined && existing.state === 'done') return meta

  const at = update.at ?? Date.now()
  const received = Math.max(existing?.received ?? 0, update.received ?? 0)
  const base = {
    key: update.key,
    userId: update.userId !== '' ? update.userId : (existing?.userId ?? ''),
    name: update.name !== '' ? update.name : (existing?.name ?? ''),
    ip: update.ip !== '' ? update.ip : (existing?.ip ?? ''),
    received,
    updatedAt: at
  }
  let next: GroupFileMemberResult
  if (update.state === 'done') {
    next = {
      ...base,
      state: 'done',
      received: Math.max(received, update.received ?? 0),
      error: ''
    }
  } else if (update.state === 'failed') {
    next = {
      ...base,
      state: 'failed',
      error: update.error !== undefined && update.error !== '' ? update.error : '下载失败'
    }
  } else {
    next = { ...base, state: update.state, error: '' }
  }
  if (index >= 0) {
    results[index] = next
  } else {
    results.push(next)
  }

  const downloadedBy = Array.isArray(record.downloadedBy)
    ? record.downloadedBy.filter((name): name is string => typeof name === 'string')
    : []
  if (next.state === 'done' && next.name !== '' && !downloadedBy.includes(next.name)) {
    downloadedBy.push(next.name)
  }
  return JSON.stringify({ ...record, downloadedBy, memberResults: results })
}

export function applyGroupFileMemberResult(
  message: GroupFileMessageState,
  update: GroupFileMemberUpdate
): GroupFileMessageState {
  return {
    status: message.status === 'failed' ? 'sent' : message.status,
    meta: applyGroupFileMemberUpdate(message.meta, update)
  }
}
