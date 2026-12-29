import { describe, expect, it } from 'vitest'
import { decodeBeacon } from './beacon'
import {
  ENET_CMD_ACK,
  ENET_CMD_CONNECT,
  ENET_CMD_DISCONNECT,
  ENET_CMD_SEND_RELIABLE,
  ENET_CMD_VERIFY,
  ENET_FLAG_ACK,
  buildReliablePayload,
  buildVerifyPayload,
  decodeDatagram,
  encodeDatagram,
  parseConnectPayload,
  parseReliablePayload
} from './enet'
import type { PrivateProfile } from './messages'
import {
  handshakeXml,
  offlineDeleteXml,
  offlineSendCompletedXml,
  readyXml,
  sendMsgXml
} from './messages'
import { decodeFrame, encodeFrame } from './frame'
import { PrivateSession } from './session'

const profile: PrivateProfile = {
  name: '本机',
  group: '',
  corporation: '',
  department: '',
  sign: '',
  status: 0,
  avatarId: 0,
  avatarMd5: ''
}

function makeSession(
  role: 'client' | 'server',
  send: (data: Buffer) => void,
  events: string[],
  now: () => number,
  ackOffline = false
): PrivateSession {
  let session: PrivateSession | null = null
  session = new PrivateSession({
    role,
    remoteIp: '127.0.0.1',
    remotePort: 9012,
    localIp: '127.0.0.1',
    localPort: 19012,
    identity: {
      userId: '0123456789abcdef0123456789abcdef',
      peerId: Buffer.alloc(16, role === 'client' ? 1 : 2)
    },
    profile,
    send,
    now,
    callbacks: {
      onText: (id, text, _images, _segments, _payloadId, offline, receiptRequest) => {
        events.push(offline ? `text:${id}:${text}:offline` : `text:${id}:${text}`)
        if (receiptRequest !== undefined) events.push(`receipt-request:${id}:${receiptRequest}`)
        // 模拟 AppService 在私有消息持久化完成后补发离线 ACK
        if (ackOffline && offline && session !== null) session.ackText(id)
      },
      onUnsupported: (id) => events.push(`unsupported:${id}`),
      onTyping: (type) => events.push(`typing:${type}`),
      onOfflineSendCompleted: (type) => events.push(`offline-send-completed:${type}`),
      onOfflineDelete: (type) => events.push(`offline-delete:${type}`),
      onRecall: (id, target) => events.push(`recall:${id}:${target}`),
      onAck: (id) => events.push(`ack:${id}`),
      onReceipt: (id) => events.push(`receipt:${id}`),
      onReadReceipt: (text) => events.push(`read-receipt:${text}`),
      onProfile: (profile) => events.push(`profile:${profile.userId}`),
      onChangeInfo: (profile) => events.push(`change-info:${profile.userId}`),
      onStatus: (status) => events.push(`status:${status}`),
      onFileOffer: (offer) => events.push(`file-offer:${offer.fileId}`),
      onFileOperate: (cmd, taskId, op) => events.push(`file-op:${cmd}:${taskId}:${op}`),
      onFileProgress: (taskId, total, recvd) =>
        events.push(`file-progress:${taskId}:${total}:${recvd}`),
      onFileReverse: (taskId) => events.push(`file-reverse:${taskId}`),
      onFolderOffer: (offer) => events.push(`folder-offer:${offer.taskId}`),
      onFolderOperate: (cmd, taskId, op) => events.push(`folder-op:${cmd}:${taskId}:${op}`),
      onFolderReverse: (taskId) => events.push(`folder-reverse:${taskId}`),
      onGroupInfo: (info) => events.push(`group-info:${info.id}:${info.name}`),
      onGroupUsers: (info, members) => events.push(`group-users:${info.id}:${members.length}`),
      onGroupMessage: (groupId, msgId, text, images, files) =>
        events.push(`group-msg:${groupId}:${msgId}:${text}:${images.length}:${files.length}`),
      onGroupRecall: (groupId, msgId, targetId) =>
        events.push(`group-recall:${groupId}:${msgId}:${targetId}`),
      onShareDownload: (reqId, shareId) => events.push(`share-dl:${reqId}:${shareId}`),
      onShareDownloadFolder: (reqId, shareId, channelId) =>
        events.push(`share-dl-folder:${reqId}:${shareId}:${channelId}`),
      onShareDownloadFolderRsp: (reqId, err, channelId) =>
        events.push(`share-folder-rsp:${reqId}:${err}:${channelId}`),
      onShareDownloadRsp: (reqId, err, fileId, size) =>
        events.push(`share-rsp:${reqId}:${err}:${fileId}:${size}`),
      onRemindFile: (groupId, name, size, folder) =>
        events.push(`remind:${groupId}:${name}:${size}:${folder}`),
      onGroupReqInfo: (groupId) => events.push(`group-req:${groupId}`),
      onGroupInfoRsp: (ret, groupId, info) =>
        events.push(`group-info-rsp:${ret}:${groupId}:${info === null ? 'none' : 'full'}`),
      onGroupDismiss: (groupId) => events.push(`group-dismiss:${groupId}`),
      onGroupExit: (groupId) => events.push(`group-exit:${groupId}`),
      onGroupKick: (groupId) => events.push(`group-kick:${groupId}`),
      onReady: (userId) => events.push(`ready-user:${userId}`),
      onSendFailed: (id) => events.push(`send-failed:${id}`),
      onState: (state) => events.push(`state:${state}`),
      onLog: () => {}
    }
  })
  return session
}

interface Pair {
  a: PrivateSession
  b: PrivateSession
  toA: Buffer[]
  toB: Buffer[]
  aEvents: string[]
  bEvents: string[]
}

function connectPair(now: () => number): Pair {
  const toA: Buffer[] = []
  const toB: Buffer[] = []
  const aEvents: string[] = []
  const bEvents: string[] = []
  return {
    a: makeSession('client', (d) => toB.push(d), aEvents, now),
    b: makeSession('server', (d) => toA.push(d), bEvents, now),
    toA,
    toB,
    aEvents,
    bEvents
  }
}

function flushAll(pair: Pair): void {
  let moved = true
  while (moved) {
    moved = false
    while (pair.toB.length > 0) {
      pair.b.receive(pair.toB.shift()!)
      moved = true
    }
    while (pair.toA.length > 0) {
      pair.a.receive(pair.toA.shift()!)
      moved = true
    }
  }
}

function appFrames(datagrams: Buffer[]): Array<{ cmd: number; xml: string }> {
  const frames: Array<{ cmd: number; xml: string }> = []
  for (const datagram of datagrams) {
    for (const command of decodeDatagram(datagram).commands) {
      if ((command.command & 0x7f) !== ENET_CMD_SEND_RELIABLE) continue
      frames.push(decodeFrame(parseReliablePayload(command.payload)))
    }
  }
  return frames
}

describe('private session', () => {
  it('reaches ready on both sides and delivers text', () => {
    const clock = 0
    const toA: Buffer[] = []
    const toB: Buffer[] = []
    const aEvents: string[] = []
    const bEvents: string[] = []
    const a = makeSession(
      'client',
      (d) => toB.push(d),
      aEvents,
      () => clock
    )
    const b = makeSession(
      'server',
      (d) => toA.push(d),
      bEvents,
      () => clock
    )
    const flush = (): void => {
      let moved = true
      while (moved) {
        moved = false
        while (toB.length > 0) {
          b.receive(toB.shift()!)
          moved = true
        }
        while (toA.length > 0) {
          a.receive(toA.shift()!)
          moved = true
        }
      }
    }
    a.start()
    flush()
    expect(a.state).toBe('ready')
    expect(b.state).toBe('ready')
    expect(a.sendText(1, 'hi')).toBe(true)
    flush()
    expect(bEvents).toContain('text:1:hi')
    expect(aEvents).toContain('ack:1')
    expect(bEvents.some((event) => event.startsWith('receipt-request:'))).toBe(false)
  })

  it('fires the receipt callback when the peer reads a sent text', () => {
    const clock = 0
    const pair = connectPair(() => clock)
    pair.a.start()
    flushAll(pair)
    expect(pair.a.state).toBe('ready')
    expect(pair.b.state).toBe('ready')
    expect(pair.a.sendText(21, '查看后回执', undefined, true)).toBe(true)
    flushAll(pair)
    expect(pair.bEvents).toContain('text:21:查看后回执')
    expect(pair.bEvents).toContain('receipt-request:21:modern')
    expect(pair.aEvents).toContain('ack:21')
    pair.b.sendReceipt(21)
    flushAll(pair)
    expect(pair.aEvents).toContain('receipt:21')
  })

  it('acknowledges a modern type 8 read receipt without delivering it as text', () => {
    const pair = connectPair(() => 0)
    pair.a.start()
    flushAll(pair)
    expect(pair.a.sendText(41, '现代回执', undefined, true)).toBe(true)
    flushAll(pair)
    expect(pair.bEvents).toContain('text:41:现代回执')
    expect(pair.bEvents).toContain('receipt-request:41:modern')
    const before = pair.bEvents.filter((event) => event.startsWith('text:')).length
    expect(pair.b.sendReadReceipt(999, '现代回执')).toBe(true)
    flushAll(pair)
    expect(pair.aEvents).toContain('read-receipt:现代回执')
    expect(pair.bEvents).toContain('ack:999')
    expect(pair.bEvents.filter((event) => event.startsWith('text:')).length).toBe(before)
    expect(pair.bEvents.some((event) => event.includes('999'))).toBe(true)
  })

  it('refuses to send before ready and closes after 120s of silence', () => {
    let clock = 0
    const sent: Buffer[] = []
    const session = makeSession(
      'client',
      (d) => sent.push(d),
      [],
      () => clock
    )
    expect(session.sendText(1, 'hi')).toBe(false)
    session.start()
    clock += 120000
    session.pump()
    expect(session.state).toBe('closed')
  })

  it('ignores malformed datagrams and reports receipts once ready', () => {
    const clock = 0
    const toA: Buffer[] = []
    const toB: Buffer[] = []
    const aEvents: string[] = []
    const a = makeSession(
      'client',
      (d) => toB.push(d),
      aEvents,
      () => clock
    )
    const b = makeSession(
      'server',
      (d) => toA.push(d),
      [],
      () => clock
    )
    const flush = (): void => {
      let moved = true
      while (moved) {
        moved = false
        while (toB.length > 0) {
          b.receive(toB.shift()!)
          moved = true
        }
        while (toA.length > 0) {
          a.receive(toA.shift()!)
          moved = true
        }
      }
    }
    expect(() => a.receive(Buffer.from('not a datagram'))).not.toThrow()
    a.start()
    flush()
    expect(a.state).toBe('ready')
    expect(b.state).toBe('ready')
    b.sendReceipt(7)
    flush()
    expect(aEvents).toContain('receipt:7')
  })

  it('replies VERIFY_CONNECT with the assigned peer id and its own session', () => {
    const clock = 0
    const pair = connectPair(() => clock)
    pair.a.start()
    const connectDatagram = pair.toB[0]!
    const connect = decodeDatagram(connectDatagram)
    expect(connect.peerId).toBe(0x0fff)
    expect(connect.commands[0]!.command).toBe(ENET_CMD_CONNECT | ENET_FLAG_ACK)
    pair.b.receive(connectDatagram)
    const verify = decodeDatagram(pair.toA[0]!)
    expect(verify.peerId).toBe(0)
    expect(verify.sessionId).toBe(1)
    expect(verify.commands[0]!.command).toBe(ENET_CMD_VERIFY | ENET_FLAG_ACK)
    expect(verify.commands[0]!.payload.readUInt16BE(0)).toBe(1)
    expect(verify.commands[0]!.payload.readUInt8(2)).toBe(1)
    expect(verify.commands[0]!.payload.readUInt8(3)).toBe(1)
    expect(pair.b.state).toBe('verifying')
  })

  it('adopts the session id from the VERIFY_CONNECT', () => {
    const clock = 0
    const sent: Buffer[] = []
    const statuses: string[] = []
    const client = makeSession(
      'client',
      (d) => sent.push(d),
      statuses,
      () => clock
    )
    client.start()
    const connectId = parseConnectPayload(decodeDatagram(sent[0]!).commands[0]!.payload).connectId
    client.receive(
      encodeDatagram(
        0,
        0x1111,
        [
          {
            command: ENET_CMD_VERIFY | ENET_FLAG_ACK,
            channelId: 0xff,
            reliableSeq: 1,
            payload: buildVerifyPayload(0, connectId, 2)
          }
        ],
        2
      )
    )
    expect(client.state).toBe('handshaking')
    const afterVerify = sent.slice(1).map((datagram) => decodeDatagram(datagram))
    expect(afterVerify[0]!.commands[0]!.command).toBe(ENET_CMD_ACK)
    expect(afterVerify.every((datagram) => datagram.sessionId === 2)).toBe(true)
    expect(afterVerify[0]!.commands[0]!.channelId).toBe(0xff)
    expect(
      afterVerify.some((datagram) =>
        datagram.commands.some((command) => (command.command & 0x7f) === ENET_CMD_SEND_RELIABLE)
      )
    ).toBe(true)
  })

  it('closes the session when the peer sends DISCONNECT', () => {
    const clock = 0
    const pair = connectPair(() => clock)
    pair.a.start()
    flushAll(pair)
    expect(pair.a.state).toBe('ready')
    const payload = Buffer.alloc(4)
    payload.writeUInt32BE(0x41424344, 0)
    pair.a.receive(
      encodeDatagram(1, 0, [
        { command: ENET_CMD_DISCONNECT, channelId: 0xff, reliableSeq: 0, payload }
      ])
    )
    expect(pair.a.state).toBe('closed')
    expect(pair.a.sendText(9, 'hi')).toBe(false)
  })

  it('closes the session when the peer sends DISCONNECT with the reliable flag', () => {
    const pair = connectPair(() => 0)
    pair.a.start()
    flushAll(pair)
    expect(pair.a.state).toBe('ready')
    const payload = Buffer.alloc(4)
    payload.writeUInt32BE(0x41424344, 0)
    pair.a.receive(
      encodeDatagram(1, 0, [
        { command: ENET_CMD_DISCONNECT | 0x40, channelId: 0xff, reliableSeq: 0, payload }
      ])
    )
    expect(pair.a.state).toBe('closed')
  })

  it('resends the same VERIFY_CONNECT when the CONNECT is repeated', () => {
    const clock = 0
    const pair = connectPair(() => clock)
    pair.a.start()
    const connect = pair.toB[0]!
    pair.b.receive(connect)
    expect(pair.b.state).toBe('verifying')
    expect(pair.toA.length).toBe(1)
    pair.b.receive(connect)
    expect(pair.b.state).toBe('verifying')
    expect(pair.toA.length).toBe(2)
    expect(pair.toA[1]!.equals(pair.toA[0]!)).toBe(true)
    expect(decodeDatagram(pair.toA[1]!).commands[0]!.command).toBe(ENET_CMD_VERIFY | ENET_FLAG_ACK)
  })

  it('waits for the VERIFY ack before sending the server hello', () => {
    const clock = 0
    const pair = connectPair(() => clock)
    pair.a.start()
    pair.b.receive(pair.toB.shift()!)
    expect(pair.b.state).toBe('verifying')
    expect(appFrames(pair.toA)).toHaveLength(0)
    pair.a.receive(pair.toA.shift()!)
    const ack = pair.toB.shift()!
    pair.b.receive(ack)
    expect(pair.b.state).toBe('handshaking')
    const hello = decodeDatagram(pair.toA[0]!).commands[0]!
    expect(hello.command).toBe(ENET_CMD_SEND_RELIABLE | ENET_FLAG_ACK)
    expect(hello.reliableSeq).toBe(1)
    const payload = parseReliablePayload(hello.payload)
    expect(payload.length).toBe(304)
    expect(payload.readUInt32BE(0)).toBe(304)
    expect(payload.readUInt32BE(4)).toBe(4)
    expect(decodeBeacon(payload)).toMatchObject({ type: 4, enetPort: 19012 })
  })

  it('retransmits the VERIFY_CONNECT when its ack is lost', () => {
    let clock = 0
    const pair = connectPair(() => clock)
    pair.a.start()
    pair.b.receive(pair.toB[0]!)
    expect(pair.toA.length).toBe(1)
    clock += 500
    pair.b.pump()
    expect(pair.toA.length).toBe(2)
    expect(pair.toA[1]!.equals(pair.toA[0]!)).toBe(true)
  })

  it('opens the handshake from the peer hello when the ack is lost', () => {
    const clock = 0
    const pair = connectPair(() => clock)
    pair.a.start()
    pair.b.receive(pair.toB.shift()!)
    pair.a.receive(pair.toA.shift()!)
    const clientHello = pair.toB[2]!
    pair.b.receive(clientHello)
    expect(pair.b.state).toBe('handshaking')
    const serverHello = pair.toA
      .map((datagram) => decodeDatagram(datagram).commands[0]!)
      .find((command) => (command.command & 0x7f) === ENET_CMD_SEND_RELIABLE)!
    expect(serverHello.reliableSeq).toBe(1)
    expect(parseReliablePayload(serverHello.payload).length).toBe(304)
  })

  it('ignores VERIFY_CONNECT with a different connect id', () => {
    const clock = 0
    const pair = connectPair(() => clock)
    pair.a.start()
    const connect = parseConnectPayload(decodeDatagram(pair.toB[0]!).commands[0]!.payload)
    const verify = encodeDatagram(0, 0, [
      {
        command: ENET_CMD_VERIFY | ENET_FLAG_ACK,
        channelId: 0xff,
        reliableSeq: 1,
        payload: buildVerifyPayload(1, (connect.connectId + 1) >>> 0)
      }
    ])
    pair.a.receive(verify)
    expect(pair.a.state).toBe('connecting')
    expect(pair.toB.length).toBe(1)
  })

  it('sends a heartbeat after 30s in ready', () => {
    let clock = 0
    const pair = connectPair(() => clock)
    pair.a.start()
    flushAll(pair)
    expect(pair.a.state).toBe('ready')
    expect(pair.b.state).toBe('ready')
    clock += 30000
    pair.a.pump()
    expect(appFrames(pair.toB).map((frame) => frame.cmd)).toContain(1016)
  })

  it('sends X_QUIT on close and refuses to send text afterwards', () => {
    const clock = 0
    const pair = connectPair(() => clock)
    pair.a.start()
    flushAll(pair)
    expect(pair.a.state).toBe('ready')
    pair.a.close()
    expect(pair.a.state).toBe('closed')
    expect(pair.a.sendText(2, 'hi')).toBe(false)
    expect(appFrames(pair.toB).map((frame) => frame.cmd)).toContain(1017)
  })

  it('fails an unacknowledged message and closes the session after the retries are spent', () => {
    let clock = 0
    const pair = connectPair(() => clock)
    pair.a.start()
    flushAll(pair)
    expect(pair.a.state).toBe('ready')
    expect(pair.a.sendText(4242, 'hi')).toBe(true)
    // 对端一个数据报都不收：可靠命令重传耗尽后消息必须标记失败，会话关闭
    pair.toB.splice(0)
    for (let step = 0; step < 40 && pair.a.state !== 'closed'; step += 1) {
      clock += 1000
      pair.a.pump()
    }
    expect(pair.a.state).toBe('closed')
    expect(pair.aEvents).toContain('send-failed:4242')
    expect(pair.a.sendText(4243, 'again')).toBe(false)
  })

  it('accepts text from a peer that sends X_READY before X_HANDSHARK', () => {
    const clock = 0
    const sent: Buffer[] = []
    const events: string[] = []
    const session = makeSession(
      'client',
      (d) => sent.push(d),
      events,
      () => clock
    )
    session.start()
    const connectId = parseConnectPayload(decodeDatagram(sent[0]!).commands[0]!.payload).connectId
    session.receive(
      encodeDatagram(
        0,
        0x1111,
        [
          {
            command: ENET_CMD_VERIFY | ENET_FLAG_ACK,
            channelId: 0xff,
            reliableSeq: 1,
            payload: buildVerifyPayload(0, connectId, 2)
          }
        ],
        2
      )
    )
    const reliable = (seq: number, cmd: number, xml: string): Buffer =>
      encodeDatagram(
        1,
        seq,
        [
          {
            command: ENET_CMD_SEND_RELIABLE | ENET_FLAG_ACK,
            channelId: 0,
            reliableSeq: seq,
            payload: buildReliablePayload(encodeFrame(cmd, xml))
          }
        ],
        2
      )
    session.receive(reliable(1, 1018, readyXml('peer')))
    expect(session.state).toBe('ready')
    session.receive(reliable(2, 1000, handshakeXml({ ...profile, name: '对端' }, 'peer-user')))
    expect(events).toContain('profile:')
    session.receive(reliable(3, 1004, sendMsgXml(77, '迟到的手势资料')))
    expect(events).toContain('text:77:迟到的手势资料')
  })

  it('defers offline delete until 1022 and routes both offline commands', () => {
    const clock = 0
    const sent: Buffer[] = []
    const events: string[] = []
    const session = makeSession(
      'client',
      (d) => sent.push(d),
      events,
      () => clock,
      true
    )
    session.start()
    const connectId = parseConnectPayload(decodeDatagram(sent[0]!).commands[0]!.payload).connectId
    session.receive(
      encodeDatagram(
        0,
        0x1111,
        [
          {
            command: ENET_CMD_VERIFY | ENET_FLAG_ACK,
            channelId: 0xff,
            reliableSeq: 1,
            payload: buildVerifyPayload(0, connectId, 2)
          }
        ],
        2
      )
    )
    const reliable = (seq: number, cmd: number, xml: string): Buffer =>
      encodeDatagram(
        1,
        seq,
        [
          {
            command: ENET_CMD_SEND_RELIABLE | ENET_FLAG_ACK,
            channelId: 0,
            reliableSeq: seq,
            payload: buildReliablePayload(encodeFrame(cmd, xml))
          }
        ],
        2
      )
    const offlineMessage = (msgId: number, payloadId: string): string =>
      sendMsgXml(msgId, '离线内容', payloadId)
        .replace('<MSG_TIME>0</MSG_TIME>', '<MSG_TIME>1790000000</MSG_TIME>')
        .replace('<OFFLINE>0</OFFLINE>', '<OFFLINE>1</OFFLINE>')

    session.receive(reliable(1, 1018, readyXml('peer')))
    session.receive(reliable(2, 1000, handshakeXml({ ...profile, name: '对端' }, 'peer-user')))
    sent.splice(0)
    events.splice(0)

    // 每条离线消息应用层持久化后立即补 ACK；重复投递也要补 ACK
    session.receive(reliable(3, 1004, offlineMessage(201, 'offline-201')))
    session.receive(reliable(4, 1004, offlineMessage(201, 'offline-201')))
    expect(events.filter((event) => event === 'text:201:离线内容:offline')).toHaveLength(2)
    let frames = appFrames(sent)
    expect(frames.map((frame) => [frame.cmd, frame.xml])).toEqual([
      [1005, '<X_SEND_MSG_ACK docver="1"><MSG_ID>201</MSG_ID></X_SEND_MSG_ACK>'],
      [1005, '<X_SEND_MSG_ACK docver="1"><MSG_ID>201</MSG_ID></X_SEND_MSG_ACK>']
    ])
    expect(frames.some((frame) => frame.cmd === 1023)).toBe(false)

    // 收到 1022 才发一次 TYPE=0 的 1023，并交给完成边界回调
    session.receive(reliable(5, 1022, offlineSendCompletedXml(0)))
    expect(events).toContain('offline-send-completed:0')
    frames = appFrames(sent)
    expect(frames.map((frame) => frame.cmd)).toEqual([1005, 1005, 1023])
    expect(events.some((event) => event.startsWith('unsupported:'))).toBe(false)

    // 对端回 1023 时识别并交给删除确认回调，仍不进入未知命令分支
    session.receive(reliable(6, 1023, offlineDeleteXml(0)))
    expect(events).toContain('offline-delete:0')
    expect(events.some((event) => event.startsWith('unsupported:'))).toBe(false)
  })

  it('sends and receives X_CHANGE_STATUS after the session is ready', () => {
    const clock = 0
    const sent: Buffer[] = []
    const events: string[] = []
    const session = makeSession(
      'client',
      (d) => sent.push(d),
      events,
      () => clock
    )
    expect(session.sendChangeStatus(1)).toBe(false)
    session.start()
    const connectId = parseConnectPayload(decodeDatagram(sent[0]!).commands[0]!.payload).connectId
    session.receive(
      encodeDatagram(
        0,
        0x1111,
        [
          {
            command: ENET_CMD_VERIFY | ENET_FLAG_ACK,
            channelId: 0xff,
            reliableSeq: 1,
            payload: buildVerifyPayload(0, connectId, 2)
          }
        ],
        2
      )
    )
    const reliable = (seq: number, cmd: number, xml: string): Buffer =>
      encodeDatagram(
        1,
        seq,
        [
          {
            command: ENET_CMD_SEND_RELIABLE | ENET_FLAG_ACK,
            channelId: 0,
            reliableSeq: seq,
            payload: buildReliablePayload(encodeFrame(cmd, xml))
          }
        ],
        2
      )
    session.receive(reliable(1, 1018, readyXml('peer')))
    sent.splice(0)
    expect(session.sendChangeStatus(1)).toBe(true)
    expect(appFrames(sent).map((frame) => frame.cmd)).toContain(1001)
    expect(appFrames(sent).find((frame) => frame.cmd === 1001)?.xml).toBe(
      '<X_CHANGE_STATUS docver="1"><STATUS>1</STATUS></X_CHANGE_STATUS>'
    )
    session.receive(
      reliable(2, 1001, '<X_CHANGE_STATUS docver="1"><STATUS>3</STATUS></X_CHANGE_STATUS>')
    )
    expect(events).toContain('status:3')
    expect(events.some((event) => event.startsWith('unsupported:'))).toBe(false)
  })
})
