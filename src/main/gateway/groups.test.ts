import { describe, expect, it } from 'vitest'
import type { GatewayBridge, GatewayGroup } from './bridge'
import { listGroupMembers, listGroups } from './groups'

const MASTER = 'aaaa1111aaaa1111aaaa1111aaaa1111'
const MEMBER = 'bbbb2222bbbb2222bbbb2222bbbb2222'
const OFFLINE = 'cccc3333cccc3333cccc3333cccc3333'

const GROUP: GatewayGroup = {
  id: 'g1',
  name: '研发群',
  masterId: MASTER,
  topic: '主题',
  announcement: '公告',
  memberCount: 3,
  updatedAt: 1_700_000_000_000,
  members: [
    { protocolId: MASTER, name: '中间机' },
    { protocolId: MEMBER, name: '李华' },
    { protocolId: OFFLINE, name: '离线的人' }
  ]
}

function bridge(overrides: Partial<GatewayBridge> = {}): GatewayBridge {
  return {
    listPeers: () => [],
    getPeer: (protocolId) =>
      protocolId === OFFLINE
        ? {
            protocolId,
            username: 'offline',
            displayName: '离线的人',
            hostname: 'PC-OFF',
            online: false,
            lastSeenAt: 1
          }
        : protocolId === MASTER
          ? {
              protocolId,
              username: 'master',
              displayName: '中间机',
              hostname: 'PC-MASTER',
              online: true,
              lastSeenAt: 1
            }
          : protocolId === MEMBER
            ? {
                protocolId,
                username: 'member',
                displayName: '李华',
                hostname: 'PC-MEMBER',
                online: true,
                lastSeenAt: 1
              }
            : null,
    listGroups: () => [GROUP],
    getGroup: (groupId) => (groupId === 'g1' ? GROUP : null),
    sendPrivateText: async () => ({ imMessageId: 0, nwtMsgId: 0, status: 'sent' }),
    sendGroupText: async () => ({ imMessageId: 0, nwtMsgId: 0, status: 'sent' }),
    sendPrivateImage: async () => ({ imMessageId: 0, nwtMsgId: 0, status: 'sent' }),
    sendGroupImage: async () => ({ imMessageId: 0, nwtMsgId: 0, status: 'sent' }),
    recall: async () => {},
    markRead: () => {},
    subscribe: () => () => {},
    ...overrides
  }
}

describe('listGroups', () => {
  it('映射群基本信息，群主名字从成员表反查', () => {
    const result = listGroups(bridge())
    expect(result.total).toBe(1)
    expect(result.groups[0]).toEqual({
      group_id: 'g1',
      name: '研发群',
      master_id: MASTER,
      master_name: '中间机',
      topic: '主题',
      announcement: '公告',
      member_count: 3,
      updated_at: new Date(GROUP.updatedAt).toISOString()
    })
  })

  it('按群资料更新时间倒序', () => {
    const older = { ...GROUP, id: 'g0', name: '旧群', updatedAt: 1 }
    const result = listGroups(bridge({ listGroups: () => [older, GROUP] }))
    expect(result.groups.map((group) => group.group_id)).toEqual(['g1', 'g0'])
  })

  it('群主不在成员表时 master_name 为空串', () => {
    const result = listGroups(bridge({ listGroups: () => [{ ...GROUP, members: [] }] }))
    expect(result.groups[0].master_name).toBe('')
  })
})

describe('listGroupMembers', () => {
  it('标记在线与群主，在线优先、群主优先', () => {
    const result = listGroupMembers(bridge(), { group_id: 'g1' })
    expect(result.total).toBe(3)
    expect(result.members).toEqual([
      { protocol_id: MASTER, name: '中间机', online: true, is_master: true },
      { protocol_id: MEMBER, name: '李华', online: true, is_master: false },
      { protocol_id: OFFLINE, name: '离线的人', online: false, is_master: false }
    ])
  })

  it('online_only 只返回在线成员', () => {
    const result = listGroupMembers(bridge(), { group_id: 'g1', online_only: true })
    expect(result.total).toBe(2)
    expect(result.members.every((member) => member.online)).toBe(true)
  })

  it('分页', () => {
    const result = listGroupMembers(bridge(), { group_id: 'g1', page: 2, page_size: 2 })
    expect(result.members).toHaveLength(1)
    expect(result.members[0].protocol_id).toBe(OFFLINE)
  })

  it('群不存在返回 -32012，参数非法返回 -32010', () => {
    expect(() => listGroupMembers(bridge(), { group_id: 'nope' })).toThrowError(
      expect.objectContaining({ rpcCode: -32012 })
    )
    expect(() => listGroupMembers(bridge(), {})).toThrowError(
      expect.objectContaining({ rpcCode: -32010 })
    )
    expect(() => listGroupMembers(bridge(), { group_id: 'g1', page_size: 500 })).toThrowError(
      expect.objectContaining({ rpcCode: -32010 })
    )
  })
})
