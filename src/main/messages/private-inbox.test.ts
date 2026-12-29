import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase } from '../store/db'
import { createRepositories } from '../store/repositories'
import type { MessageInfo } from '../../shared/domain'
import { PrivateIncomingInbox } from './private-inbox'

const tempDirs: string[] = []

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lanpost-private-inbox-'))
  tempDirs.push(dir)
  return join(dir, 'lanpost.db')
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

function input(
  payloadId: string,
  senderId = 'user-a'
): Parameters<PrivateIncomingInbox['receive']>[0] {
  return {
    senderId,
    peerKey: senderId,
    peerName: senderId === 'user-a' ? '甲' : '乙',
    text: '离线消息',
    remoteSeq: 101,
    payloadId,
    meta: JSON.stringify({ source: 'private', msgId: '101', nwtPayloadId: payloadId })
  }
}

describe('PrivateIncomingInbox', () => {
  it('persists one message and one side effect across duplicates and restarts', () => {
    const file = tempDb()
    const db = openDatabase(file)
    const inserted: MessageInfo[] = []
    const inbox = new PrivateIncomingInbox(db, (_input, message) => {
      inserted.push(message)
    })

    expect(inbox.receive(input('payload-1'))).not.toBeNull()
    expect(inbox.receive(input('payload-1'))).toBeNull()

    expect(db.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 1 })
    expect(db.prepare('SELECT unread FROM conversations').get()).toEqual({ unread: 1 })
    expect(inserted).toHaveLength(1)
    db.close()

    const reopened = openDatabase(file)
    const afterRestart: MessageInfo[] = []
    const restarted = new PrivateIncomingInbox(reopened, (_input, message) => {
      afterRestart.push(message)
    })
    expect(restarted.receive(input('payload-1'))).toBeNull()
    expect(reopened.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 1 })
    expect(reopened.prepare('SELECT unread FROM conversations').get()).toEqual({ unread: 1 })
    expect(afterRestart).toHaveLength(0)
    reopened.close()
  })

  it('uses the real sender together with the payload id as the deduplication key', () => {
    const db = openDatabase(tempDb())
    const inserted: MessageInfo[] = []
    const inbox = new PrivateIncomingInbox(db, (_input, message) => {
      inserted.push(message)
    })

    inbox.receive(input('same-payload', 'user-a'))
    inbox.receive(input('same-payload', 'user-b'))

    expect(db.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 2 })
    expect(inserted.map((message) => message.conversationId).sort()).toEqual([
      'direct:user-a',
      'direct:user-b'
    ])
    db.close()
  })

  it('backfills existing v7 messages when the deduplication table is added', () => {
    const file = tempDb()
    const db = openDatabase(file)
    db.prepare(
      `INSERT INTO peers (key, ip, port, user, host, name, last_seen)
       VALUES ('user-a', '10.0.0.1', 0, 'user-a', '', '甲', 1)`
    ).run()
    const repos = createRepositories(db)
    const conversation = repos.conversations.ensureDirect('user-a', '甲')
    repos.messages.insertIncoming(
      conversation.id,
      '升级前收到的消息',
      1,
      'text',
      JSON.stringify({ source: 'private', msgId: '1', nwtPayloadId: 'payload-old' })
    )
    db.prepare('UPDATE conversations SET unread = 1 WHERE id = ?').run(conversation.id)
    db.exec('DROP TABLE private_inbound_payloads')
    db.exec('PRAGMA user_version = 7')
    db.close()

    const upgraded = openDatabase(file)
    expect(
      upgraded.prepare('SELECT sender_id, payload_id FROM private_inbound_payloads').all()
    ).toEqual([{ sender_id: 'user-a', payload_id: 'payload-old' }])
    const inserted: MessageInfo[] = []
    const inbox = new PrivateIncomingInbox(upgraded, (_input, message) => {
      inserted.push(message)
    })
    expect(inbox.receive(input('payload-old'))).toBeNull()
    expect(upgraded.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 1 })
    expect(upgraded.prepare('SELECT unread FROM conversations').get()).toEqual({ unread: 1 })
    expect(inserted).toHaveLength(0)
    upgraded.close()
  })

  it('backfills by the migrated user id when upgrading a legacy peer key', () => {
    const file = tempDb()
    const db = openDatabase(file)
    db.prepare(
      `INSERT INTO peers (key, ip, port, user, host, name, last_seen)
       VALUES ('10.0.0.1|alice', '10.0.0.1', 0, 'alice', '', '爱丽丝', 1)`
    ).run()
    const repos = createRepositories(db)
    const conversation = repos.conversations.ensureDirect('10.0.0.1|alice', '爱丽丝')
    repos.messages.insertIncoming(
      conversation.id,
      '旧联系人键下的消息',
      1,
      'text',
      JSON.stringify({ source: 'private', msgId: '1', nwtPayloadId: 'payload-legacy' })
    )
    db.prepare('UPDATE conversations SET unread = 1 WHERE id = ?').run(conversation.id)
    db.exec('DROP TABLE private_inbound_payloads')
    db.exec('PRAGMA user_version = 4')
    db.close()

    const upgraded = openDatabase(file)
    expect(upgraded.prepare('SELECT key FROM peers').all()).toEqual([{ key: 'alice' }])
    expect(upgraded.prepare('SELECT id FROM conversations').all()).toEqual([{ id: 'direct:alice' }])
    expect(
      upgraded.prepare('SELECT sender_id, payload_id FROM private_inbound_payloads').all()
    ).toEqual([{ sender_id: 'alice', payload_id: 'payload-legacy' }])
    const inserted: MessageInfo[] = []
    const inbox = new PrivateIncomingInbox(upgraded, (_input, message) => {
      inserted.push(message)
    })
    expect(inbox.receive(input('payload-legacy', 'alice'))).toBeNull()
    expect(upgraded.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 1 })
    expect(upgraded.prepare('SELECT unread FROM conversations').get()).toEqual({ unread: 1 })
    expect(inserted).toHaveLength(0)
    upgraded.close()
  })
})
