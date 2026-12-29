import { describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import type { FileTaskInfo, PeerInfo } from '../../shared/domain'
import { openDatabase } from './db'
import {
  ConversationRepository,
  FileRepository,
  MessageRepository,
  PeerRepository,
  createRepositories
} from './repositories'

function openMemory(): DatabaseSync {
  return openDatabase(':memory:')
}

function makePeer(key: string, overrides: Partial<PeerInfo> = {}): PeerInfo {
  return {
    key,
    ip: '10.0.0.1',
    port: 0,
    user: key.split('|')[1] ?? key,
    host: 'lanpost-pc',
    name: '爱丽丝',
    group: '',
    corporation: '',
    department: '',
    sign: '',
    status: 0,
    corpId: '',
    online: false,
    ready: false,
    lastSeen: 0,
    unread: 0,
    alias: '',
    ...overrides
  }
}

function makeFile(
  id: string,
  conversationId: string,
  overrides: Partial<FileTaskInfo> = {}
): FileTaskInfo {
  return {
    id,
    messageId: null,
    conversationId,
    direction: 'in',
    name: '报告.pdf',
    size: 1024,
    mtime: 1700000000000,
    fileId: 'file-1',
    packetId: 7,
    path: '',
    state: 'waiting',
    received: 0,
    error: '',
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides
  }
}

describe('ConversationRepository', () => {
  it('creates a direct conversation once and keeps its title', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)

    const created = conversations.ensureDirect('10.0.0.1|alice', '爱丽丝')
    expect(created.id).toBe('direct:10.0.0.1|alice')
    expect(created.kind).toBe('direct')
    expect(created.peerKey).toBe('10.0.0.1|alice')
    expect(created.title).toBe('爱丽丝')
    expect(created.unread).toBe(0)
    expect(created.draft).toBe('')
    expect(created.lastReadMessageId).toBe(0)

    const again = conversations.ensureDirect('10.0.0.1|alice', '另一个名字')
    expect(again.id).toBe(created.id)
    expect(again.title).toBe('爱丽丝')
    expect(conversations.list()).toHaveLength(1)
    expect(conversations.get('missing')).toBeNull()

    db.close()
  })

  it('orders conversations by pinned then last message time', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)
    const first = conversations.ensureDirect('1|a', '甲')
    const second = conversations.ensureDirect('1|b', '乙')
    const third = conversations.ensureDirect('1|c', '丙')

    conversations.touch(first.id, 100, 0)
    conversations.touch(second.id, 300, 0)
    conversations.touch(third.id, 200, 0)
    expect(conversations.list().map((item) => item.id)).toEqual([second.id, third.id, first.id])

    conversations.setPinned(first.id, true)
    expect(conversations.list().map((item) => item.id)).toEqual([first.id, second.id, third.id])

    conversations.setPinned(first.id, false)
    conversations.setMuted(second.id, true)
    const muted = conversations.get(second.id)
    expect(muted?.pinned).toBe(false)
    expect(muted?.muted).toBe(true)

    conversations.saveDraft(third.id, '还没发出去的字')
    expect(conversations.get(third.id)?.draft).toBe('还没发出去的字')

    conversations.setTitle(third.id, '丙的新名字')
    expect(conversations.get(third.id)?.title).toBe('丙的新名字')

    db.close()
  })

  it('clears unread and records the last read message', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)
    const messages = new MessageRepository(db)
    const conversation = conversations.ensureDirect('1|a', '甲')

    const first = messages.insertIncoming(conversation.id, '第一条', 1)
    const second = messages.insertIncoming(conversation.id, '第二条', 2)
    conversations.touch(conversation.id, 100, 2)
    expect(conversations.get(conversation.id)?.unread).toBe(2)

    conversations.markRead(conversation.id, second.id)
    const read = conversations.get(conversation.id)
    expect(read?.unread).toBe(0)
    expect(read?.lastReadMessageId).toBe(second.id)
    expect(read?.lastReadMessageId).toBeGreaterThan(first.id)

    conversations.touch(conversation.id, 200, -5)
    expect(conversations.get(conversation.id)?.unread).toBe(0)

    db.close()
  })

  it('unreadIds 只返回有未读的会话，latestId 返回会话的最新消息', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)
    const messages = new MessageRepository(db)
    const withUnread = conversations.ensureDirect('1|a', '甲')
    const clean = conversations.ensureDirect('1|b', '乙')
    const empty = conversations.ensureDirect('1|c', '丙')

    messages.insertIncoming(withUnread.id, '一', 1)
    const second = messages.insertIncoming(withUnread.id, '二', 2)
    conversations.touch(withUnread.id, 100, 2)
    const cleanMessage = messages.insertIncoming(clean.id, '三', 3)
    conversations.touch(clean.id, 100, 0)

    expect(conversations.unreadIds()).toEqual([withUnread.id])
    expect(messages.latestId(withUnread.id)).toBe(second.id)
    expect(messages.latestId(clean.id)).toBe(cleanMessage.id)
    expect(messages.latestId(empty.id)).toBeNull()

    conversations.markRead(withUnread.id, second.id)
    expect(conversations.unreadIds()).toEqual([])

    db.close()
  })
})

describe('MessageRepository', () => {
  it('pages newest first from the database and returns oldest to newest', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)
    const messages = new MessageRepository(db)
    const conversation = conversations.ensureDirect('1|a', '甲')

    const inserted = [
      messages.insertIncoming(conversation.id, '一', 1),
      messages.insertOutgoing(conversation.id, '二', 2),
      messages.insertIncoming(conversation.id, '三', 3),
      messages.insertOutgoing(conversation.id, '四', 4),
      messages.insertIncoming(conversation.id, '五', 5)
    ]

    const latest = messages.list(conversation.id, undefined, 2)
    expect(latest.messages.map((message) => message.id)).toEqual([inserted[3].id, inserted[4].id])
    expect(latest.hasMore).toBe(true)

    const middle = messages.list(conversation.id, inserted[3].id, 2)
    expect(middle.messages.map((message) => message.id)).toEqual([inserted[1].id, inserted[2].id])
    expect(middle.hasMore).toBe(true)

    const oldest = messages.list(conversation.id, inserted[1].id, 2)
    expect(oldest.messages.map((message) => message.id)).toEqual([inserted[0].id])
    expect(oldest.hasMore).toBe(false)

    expect(messages.list(conversation.id)).toMatchObject({ hasMore: false })
    expect(messages.list(conversation.id).messages).toHaveLength(5)
    expect(messages.list('missing').messages).toEqual([])

    db.close()
  })

  it('searches history by category and keyword, newest first', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)
    const messages = new MessageRepository(db)
    const conversation = conversations.ensureDirect('1|a', '甲')

    const text = messages.insertIncoming(conversation.id, '季度报告已发', 1)
    messages.insertOutgoing(conversation.id, '收到，我看看', 2)
    const image = messages.insertOutgoing(
      conversation.id,
      '[图片]',
      3,
      'text',
      '{"segments":[{"kind":"image","value":"f1|md5"}]}'
    )
    const file = messages.insertOutgoing(conversation.id, '合同.pdf', 4, 'file', '{}')
    const folder = messages.insertOutgoing(conversation.id, '资料文件夹', 5, 'folder', '{}')

    const plain = messages.search({ conversationId: conversation.id, category: 'message' })
    // 历史窗口最新在上
    expect(plain.messages.map((message) => message.text)).toEqual(['收到，我看看', '季度报告已发'])
    expect(plain.total).toBe(2)
    // 日历上能点的日期：这两条消息所在的那天
    const dayOf = new Date(text.createdAt)
    const dayKey = `${dayOf.getFullYear()}-${String(dayOf.getMonth() + 1).padStart(2, '0')}-${String(
      dayOf.getDate()
    ).padStart(2, '0')}`
    expect(plain.days).toContain(dayKey)

    const images = messages.search({ conversationId: conversation.id, category: 'image' })
    expect(images.messages.map((message) => message.id)).toEqual([image.id])
    expect(images.total).toBe(1)

    const files = messages.search({ conversationId: conversation.id, category: 'file' })
    // 同样是最新在上：文件夹比文件晚发
    expect(files.messages.map((message) => message.id)).toEqual([folder.id, file.id])
    expect(files.total).toBe(2)

    const hit = messages.search({
      conversationId: conversation.id,
      category: 'message',
      query: '季度'
    })
    expect(hit.messages.map((message) => message.id)).toEqual([text.id])

    const byName = messages.search({
      conversationId: conversation.id,
      category: 'file',
      query: '合同'
    })
    expect(byName.messages.map((message) => message.id)).toEqual([file.id])

    // 通配符按字面处理，不会把所有消息都捞出来
    const wildcard = messages.search({
      conversationId: conversation.id,
      category: 'message',
      query: '%'
    })
    expect(wildcard.messages).toEqual([])

    // 按偏移分页：每页一条，从最新往老的走
    const firstPage = messages.search({
      conversationId: conversation.id,
      category: 'message',
      limit: 1
    })
    expect(firstPage.messages.map((message) => message.text)).toEqual(['收到，我看看'])
    expect(firstPage.total).toBe(2)
    const secondPage = messages.search({
      conversationId: conversation.id,
      category: 'message',
      limit: 1,
      offset: 1
    })
    expect(secondPage.messages.map((message) => message.text)).toEqual(['季度报告已发'])

    // 日期是筛选条件：只看这一天
    const startOfDay = new Date(text.createdAt)
    startOfDay.setHours(0, 0, 0, 0)
    const endOfDay = new Date(startOfDay)
    endOfDay.setDate(endOfDay.getDate() + 1)
    const byDate = messages.search({
      conversationId: conversation.id,
      category: 'message',
      dateFrom: startOfDay.getTime(),
      dateTo: endOfDay.getTime(),
      limit: 50
    })
    expect(byDate.total).toBe(2)
    expect(byDate.messages.map((message) => message.text)).toEqual(['收到，我看看', '季度报告已发'])

    // 换成没有消息的一天：一条都不给，可点日期不受日期筛选影响
    const emptyDay = messages.search({
      conversationId: conversation.id,
      category: 'message',
      dateFrom: startOfDay.getTime() - 86400000,
      dateTo: startOfDay.getTime(),
      limit: 50
    })
    expect(emptyDay.messages).toEqual([])
    expect(emptyDay.total).toBe(0)
    expect(emptyDay.days).toEqual(plain.days)

    const missing = messages.search({ conversationId: 'missing', category: 'message' })
    expect(missing.messages).toEqual([])
    expect(missing.total).toBe(0)

    db.close()
  })

  it('returns a window around a message so the chat can jump to it', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)
    const messages = new MessageRepository(db)
    const conversation = conversations.ensureDirect('1|a', '甲')
    const inserted = [
      messages.insertIncoming(conversation.id, '一', 1),
      messages.insertOutgoing(conversation.id, '二', 2),
      messages.insertIncoming(conversation.id, '三', 3),
      messages.insertOutgoing(conversation.id, '四', 4),
      messages.insertIncoming(conversation.id, '五', 5)
    ]

    const whole = messages.around(conversation.id, inserted[2].id, 10)
    expect(whole.messages.map((message) => message.id)).toEqual(inserted.map((row) => row.id))
    expect(whole.hasMore).toBe(false)

    const limited = messages.around(conversation.id, inserted[2].id, 1)
    expect(limited.messages.map((message) => message.id)).toEqual([
      inserted[1].id,
      inserted[2].id,
      inserted[3].id
    ])
    expect(limited.hasMore).toBe(true)

    expect(messages.around(conversation.id, 999999)).toEqual({
      messages: [],
      hasMore: false
    })

    db.close()
  })

  it('lists only private incoming messages of a conversation', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)
    const messages = new MessageRepository(db)
    const conversation = conversations.ensureDirect('127.0.0.1|abc', 'p')
    messages.insertIncoming(conversation.id, 'private', 1)
    messages.insertIncoming(
      conversation.id,
      'private',
      2,
      'text',
      '{"source":"private","msgId":"2"}'
    )
    const rows = messages.listPrivateIncoming(conversation.id)
    expect(rows.map((row) => row.text)).toEqual(['private'])
    expect(rows[0].remoteSeq).toBe(2)
    db.close()
  })

  it('matches modern read receipts to the newest active outgoing text', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)
    const messages = new MessageRepository(db)
    const conversation = conversations.ensureDirect('1|a', '甲')
    const other = conversations.ensureDirect('2|b', '乙')
    const failed = messages.insertOutgoing(
      conversation.id,
      '重复内容',
      101,
      'text',
      '{"nwtPayloadId":"a"}'
    )
    messages.setStatus(failed.id, 'failed')
    const active = messages.insertOutgoing(
      conversation.id,
      '重复内容',
      102,
      'text',
      '{"nwtPayloadId":"b"}'
    )
    messages.setStatus(active.id, 'delivered')
    const queued = messages.insertOutgoing(conversation.id, '重复内容', 0)
    messages.setStatus(queued.id, 'queued')
    messages.insertOutgoing(conversation.id, '别的内容', 103, 'text', '{"nwtPayloadId":"c"}')
    messages.insertOutgoing(conversation.id, '重复内容', 104, 'text', '{}')
    const read = messages.insertOutgoing(
      conversation.id,
      '重复内容',
      105,
      'text',
      '{"nwtPayloadId":"d"}'
    )
    messages.setStatus(read.id, 'read')
    const laterActive = messages.insertOutgoing(
      conversation.id,
      '重复内容',
      106,
      'text',
      '{"nwtPayloadId":"e"}'
    )
    messages.insertOutgoing(other.id, '重复内容', 107, 'text', '{"nwtPayloadId":"f"}')

    expect(messages.findUnreadOutgoingPrivateText(conversation.id, '重复内容')?.id).toBe(
      laterActive.id
    )
    messages.setStatus(laterActive.id, 'read')
    expect(messages.findUnreadOutgoingPrivateText(conversation.id, '重复内容')?.id).toBe(active.id)
    messages.setStatus(active.id, 'read')
    expect(messages.findUnreadOutgoingPrivateText(conversation.id, '重复内容')?.id).toBe(failed.id)
    expect(messages.findUnreadOutgoingPrivateText(conversation.id, '不存在')).toBeNull()
    expect(messages.findUnreadOutgoingPrivateText(other.id, '重复内容')?.remoteSeq).toBe(107)
    db.close()
  })

  it('returns only queued outgoing messages in the original order', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)
    const messages = new MessageRepository(db)
    const conversation = conversations.ensureDirect('1|a', '甲')

    const first = messages.insertOutgoing(conversation.id, '一', 0)
    const second = messages.insertOutgoing(conversation.id, '二', 0)
    const sent = messages.insertOutgoing(conversation.id, '三', 3)
    messages.insertIncoming(conversation.id, '对方', 4)
    messages.setStatus(first.id, 'queued')
    messages.setStatus(second.id, 'queued')
    messages.setStatus(sent.id, 'sent')

    const queued = messages.queued(conversation.id)
    expect(queued.map((message) => message.text)).toEqual(['一', '二'])
    expect(queued.every((message) => message.direction === 'out')).toBe(true)
    expect(messages.queued('missing')).toEqual([])

    messages.setRemoteSeq(second.id, 9)
    expect(messages.getMessage(second.id)?.remoteSeq).toBe(9)
    db.close()
  })

  it('maps directions, statuses and metadata', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)
    const messages = new MessageRepository(db)
    const conversation = conversations.ensureDirect('1|a', '甲')

    const incoming = messages.insertIncoming(
      conversation.id,
      '收到文件',
      42,
      'file',
      '{"fileId":"f1"}'
    )
    expect(incoming).toMatchObject({
      conversationId: conversation.id,
      direction: 'in',
      kind: 'file',
      text: '收到文件',
      remoteSeq: 42,
      status: 'delivered',
      meta: '{"fileId":"f1"}'
    })

    const outgoing = messages.insertOutgoing(conversation.id, '发出', 0)
    expect(outgoing).toMatchObject({
      direction: 'out',
      kind: 'text',
      status: 'sending',
      meta: '{}',
      remoteSeq: 0
    })
    expect(outgoing.createdAt).toBeGreaterThan(0)

    messages.setStatus(outgoing.id, 'sent')
    messages.setRemoteSeq(outgoing.id, 43)
    const updated = messages.getMessage(outgoing.id)
    expect(updated?.status).toBe('sent')
    expect(updated?.remoteSeq).toBe(43)
    expect(messages.getMessage(9999)).toBeNull()

    db.close()
  })
})

describe('PeerRepository', () => {
  it('keeps the stored mac when events arrive without one', () => {
    const db = openMemory()
    const peers = new PeerRepository(db)
    peers.upsert(makePeer('alice', { mac: 'aa:bb:cc:dd:ee:01' }))
    peers.upsert(makePeer('alice', { name: 'Alice 2' }))
    expect(peers.get('alice')?.mac).toBe('aa:bb:cc:dd:ee:01')
    db.close()
  })

  it('writes the mac to every peer sharing an address', () => {
    const db = openMemory()
    const peers = new PeerRepository(db)
    peers.upsert(makePeer('old-ip', { ip: '10.0.0.1' }))
    peers.upsert(makePeer('user-1', { ip: '10.0.0.1' }))
    peers.setMacByIp('10.0.0.1', 'aa:bb:cc:dd:ee:02')
    expect(
      peers
        .byMac('aa:bb:cc:dd:ee:02')
        .map((peer) => peer.key)
        .sort()
    ).toEqual(['old-ip', 'user-1'])
    db.close()
  })

  it('removes the peer together with its avatar record', () => {
    const db = openMemory()
    const peers = new PeerRepository(db)
    peers.upsert(makePeer('alice'))
    peers.setAvatar('alice', 7, 'avatar-md5')
    peers.remove('alice')
    expect(peers.get('alice')).toBeNull()
    expect(db.prepare('SELECT COUNT(*) AS n FROM peer_avatars').get()).toEqual({ n: 0 })
    db.close()
  })

  it('preserves the local alias while refreshing peer details', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)
    const peers = new PeerRepository(db)
    const conversation = conversations.ensureDirect('10.0.0.1|alice', '爱丽丝')
    conversations.touch(conversation.id, 100, 3)

    peers.upsert(makePeer('10.0.0.1|alice', { group: '研发部', alias: '初次别名' }))
    peers.setAlias('10.0.0.1|alice', '老爱')

    peers.upsert(
      makePeer('10.0.0.1|alice', {
        ip: '10.0.0.9',
        name: 'Alice',
        group: '测试部',
        online: true,
        ready: true,
        lastSeen: 50,
        alias: '对方覆盖别名'
      })
    )

    const stored = peers.get('10.0.0.1|alice')
    expect(stored).toMatchObject({
      key: '10.0.0.1|alice',
      ip: '10.0.0.9',
      name: 'Alice',
      group: '测试部',
      online: true,
      ready: true,
      lastSeen: 50,
      unread: 3,
      alias: '老爱'
    })

    peers.setOnline('10.0.0.1|alice', false, 60)
    const offline = peers.get('10.0.0.1|alice')
    expect(offline?.online).toBe(false)
    expect(offline?.lastSeen).toBe(60)

    expect(peers.list()).toHaveLength(1)
    expect(peers.get('missing')).toBeNull()

    db.close()
  })

  it('lists peers sorted by display name', () => {
    const db = openMemory()
    const peers = new PeerRepository(db)
    peers.upsert(makePeer('2|bob', { name: '鲍勃' }))
    peers.upsert(makePeer('1|alice', { name: '爱丽丝' }))

    expect(peers.list().map((peer) => peer.key)).toEqual(['1|alice', '2|bob'])

    db.close()
  })

  it('stores the avatar id and md5 for a peer', () => {
    const db = openMemory()
    const peers = new PeerRepository(db)
    peers.upsert(makePeer('1|alice'))
    expect(peers.get('1|alice')).toMatchObject({ avatarMd5: '', avatarId: 0 })

    peers.setAvatar('1|alice', 13059, '0487b245837023b1e83050076254759a')
    expect(peers.get('1|alice')).toMatchObject({
      avatarId: 13059,
      avatarMd5: '0487b245837023b1e83050076254759a'
    })
    expect(peers.list()[0]).toMatchObject({
      avatarMd5: '0487b245837023b1e83050076254759a'
    })

    db.close()
  })
})

describe('FileRepository', () => {
  it('stores tasks and updates transfer state', () => {
    const db = openMemory()
    const conversations = new ConversationRepository(db)
    const messages = new MessageRepository(db)
    const files = new FileRepository(db)
    const conversation = conversations.ensureDirect('1|a', '甲')
    const message = messages.insertIncoming(conversation.id, '文件来了', 1, 'file')
    const other = conversations.ensureDirect('1|b', '乙')

    files.upsert(makeFile('in-1', conversation.id, { messageId: message.id }))
    files.upsert(
      makeFile('out-1', other.id, {
        direction: 'out',
        name: '照片.png',
        state: 'offered',
        createdAt: 1700000001000,
        updatedAt: 1700000001000
      })
    )

    expect(files.get('in-1')).toMatchObject({
      messageId: message.id,
      conversationId: conversation.id,
      direction: 'in',
      state: 'waiting',
      received: 0
    })
    expect(files.get('missing')).toBeNull()
    expect(files.list(conversation.id).map((task) => task.id)).toEqual(['in-1'])
    expect(files.list().map((task) => task.id)).toEqual(['in-1', 'out-1'])

    files.updateState('in-1', 'transferring', 512, '')
    expect(files.get('in-1')).toMatchObject({ state: 'transferring', received: 512, path: '' })

    files.updateState('in-1', 'done', 1024, '', 'C:/recv/报告.pdf')
    const done = files.get('in-1')
    expect(done).toMatchObject({
      state: 'done',
      received: 1024,
      error: '',
      path: 'C:/recv/报告.pdf'
    })

    files.updateState('in-1', 'failed', 1024, '连接中断')
    expect(files.get('in-1')).toMatchObject({
      state: 'failed',
      error: '连接中断',
      path: 'C:/recv/报告.pdf'
    })

    db.close()
  })

  it('stores and updates cached images by md5', () => {
    const db = openDatabase(':memory:')
    const { images } = createRepositories(db)
    expect(images.get('abc')).toBeNull()
    images.put('abc', 'C:/recv/a.png', 10)
    expect(images.get('abc')).toEqual({ path: 'C:/recv/a.png', size: 10 })
    images.put('abc', 'C:/recv/b.png', 20)
    expect(images.get('abc')).toEqual({ path: 'C:/recv/b.png', size: 20 })
    db.close()
  })
})
