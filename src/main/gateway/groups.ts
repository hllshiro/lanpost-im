import { gwError } from './errors'
import type { GatewayBridge, GatewayGroup } from './bridge'

export interface GroupListItem {
  group_id: string
  name: string
  master_id: string
  master_name: string
  topic: string
  announcement: string
  member_count: number
  updated_at: string
}

export interface ListGroupsResult {
  total: number
  groups: GroupListItem[]
}

export interface GroupMemberItem {
  protocol_id: string
  name: string
  online: boolean
  is_master: boolean
}

export interface ListGroupMembersResult {
  group_id: string
  name: string
  total: number
  page: number
  page_size: number
  members: GroupMemberItem[]
}

const DEFAULT_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 200

function toGroupItem(group: GatewayGroup): GroupListItem {
  const master = group.members.find((member) => member.protocolId === group.masterId)
  return {
    group_id: group.id,
    name: group.name,
    master_id: group.masterId,
    master_name: master?.name ?? '',
    topic: group.topic,
    announcement: group.announcement,
    member_count: group.memberCount,
    updated_at: new Date(group.updatedAt).toISOString()
  }
}

/** 本地群列表：按群资料更新时间倒序；只包含本机见过的群。 */
export function listGroups(bridge: Pick<GatewayBridge, 'listGroups'>): ListGroupsResult {
  const groups = [...bridge.listGroups()].sort((a, b) => b.updatedAt - a.updatedAt)
  return { total: groups.length, groups: groups.map(toGroupItem) }
}

function integerParam(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw gwError('INVALID_ARGUMENT', `${name} 必须是整数`)
  }
  return value
}

function parseGroupId(params: Record<string, unknown>): string {
  const groupId = params.group_id
  if (typeof groupId !== 'string' || groupId.length === 0) {
    throw gwError('INVALID_ARGUMENT', 'group_id 必须是非空字符串')
  }
  return groupId
}

/** 群成员：在线状态来自本机名册，排序为在线、群主、名字。 */
export function listGroupMembers(
  bridge: Pick<GatewayBridge, 'getGroup' | 'getPeer'>,
  params: Record<string, unknown>
): ListGroupMembersResult {
  const groupId = parseGroupId(params)
  const onlineOnly = params.online_only
  if (onlineOnly !== undefined && onlineOnly !== null && typeof onlineOnly !== 'boolean') {
    throw gwError('INVALID_ARGUMENT', 'online_only 必须是布尔值或 null')
  }
  const page = integerParam(params.page, 'page', 1)
  const pageSize = integerParam(params.page_size, 'page_size', DEFAULT_PAGE_SIZE)
  if (page < 1) throw gwError('INVALID_ARGUMENT', 'page 必须大于等于 1')
  if (pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw gwError('INVALID_ARGUMENT', `page_size 必须在 1..${MAX_PAGE_SIZE}`)
  }

  const group = bridge.getGroup(groupId)
  if (!group) throw gwError('GROUP_NOT_FOUND')

  const members: GroupMemberItem[] = group.members
    .map((member) => ({
      protocol_id: member.protocolId,
      name: member.name,
      online: bridge.getPeer(member.protocolId)?.online ?? false,
      is_master: member.protocolId === group.masterId
    }))
    .filter((member) => (onlineOnly === true ? member.online : true))

  members.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1
    if (a.is_master !== b.is_master) return a.is_master ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })

  const start = (page - 1) * pageSize
  return {
    group_id: group.id,
    name: group.name,
    total: members.length,
    page,
    page_size: pageSize,
    members: members.slice(start, start + pageSize)
  }
}
