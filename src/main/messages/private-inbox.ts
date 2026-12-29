import type { DatabaseSync } from 'node:sqlite'
import type { MessageInfo } from '../../shared/domain'
import { createRepositories } from '../store/repositories'

export interface PrivateIncomingInput {
  senderId: string
  peerKey: string
  peerName: string
  text: string
  remoteSeq: number
  payloadId: string
  meta: string
}

export class PrivateIncomingInbox {
  private readonly repos

  constructor(
    private readonly db: DatabaseSync,
    private readonly onInserted: (input: PrivateIncomingInput, message: MessageInfo) => void
  ) {
    this.repos = createRepositories(db)
  }

  receive(input: PrivateIncomingInput): MessageInfo | null {
    if (input.senderId === '') {
      throw new Error('私有消息缺少真实发送者')
    }
    this.db.exec('BEGIN IMMEDIATE')
    let message: MessageInfo
    try {
      if (input.payloadId !== '') {
        const claim = this.db
          .prepare(
            `INSERT OR IGNORE INTO private_inbound_payloads (sender_id, payload_id, created_at)
             VALUES (?, ?, ?)`
          )
          .run(input.senderId, input.payloadId, Date.now())
        if (claim.changes === 0) {
          this.db.exec('COMMIT')
          return null
        }
      }
      const conversation = this.repos.conversations.ensureDirect(
        input.peerKey,
        input.peerName || input.peerKey
      )
      message = this.repos.messages.insertIncoming(
        conversation.id,
        input.text,
        input.remoteSeq,
        'text',
        input.meta
      )
      this.repos.conversations.touch(conversation.id, message.createdAt, 1)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.onInserted(input, message)
    return message
  }
}
