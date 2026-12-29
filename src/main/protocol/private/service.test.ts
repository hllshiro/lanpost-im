import { createSocket, type Socket } from 'node:dgram'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../../store/db'
import { PrivateIncomingInbox } from '../../messages/private-inbox'
import { decodeBeacon, encodeBeacon } from './beacon'
import {
  ENET_CMD_ACK,
  ENET_CMD_CONNECT,
  ENET_CMD_DISCONNECT,
  ENET_CMD_SEND_RELIABLE,
  ENET_CMD_VERIFY,
  ENET_FLAG_ACK,
  buildAckPayload,
  buildConnectPayload,
  buildReliablePayload,
  buildVerifyPayload,
  decodeDatagram,
  encodeDatagram,
  parseConnectPayload,
  parseReliablePayload,
  parseVerifyPayload
} from './enet'
import {
  handshakeXml,
  offlineDeleteXml,
  offlineSendCompletedXml,
  readyXml,
  sendMsgXml
} from './messages'
import { decodeFrame, encodeFrame } from './frame'
import { PrivateService, type PrivateServiceOptions } from './service'

const cleanups: Array<() => void> = []

const testProfile = {
  name: '本机',
  group: '',
  corporation: '',
  department: '',
  sign: '',
  status: 0,
  avatarId: 0,
  avatarMd5: ''
}

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
})

interface FakePeer {
  socket: Socket
  port: number
  received: Buffer[]
}

async function fakePeer(port = 0, address = '127.0.0.1'): Promise<FakePeer> {
  const socket = createSocket('udp4')
  const received: Buffer[] = []
  socket.on('message', (data) => received.push(data))
  await new Promise<void>((resolve) => socket.bind(port, address, resolve))
  cleanups.push(() => socket.close())
  return { socket, port: socket.address().port, received }
}

async function freeUdpPort(): Promise<number> {
  const socket = createSocket('udp4')
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve))
  const port = socket.address().port
  await new Promise<void>((resolve) => socket.close(() => resolve()))
  return port
}

async function twoFreePorts(): Promise<[number, number]> {
  for (;;) {
    const first = await freeUdpPort()
    const second = await freeUdpPort()
    if (first !== second) return [first, second]
  }
}

function options(
  port: number,
  callbacks: Partial<PrivateServiceOptions['callbacks']> = {}
): PrivateServiceOptions {
  return {
    identity: { userId: '0123456789abcdef0123456789abcdef', peerId: Buffer.alloc(16, 2) },
    profile: testProfile,
    bindAddr: '127.0.0.1',
    beaconPort: 0,
    enetPort: 0,
    localIp: '127.0.0.1',
    seeds: [{ ip: '127.0.0.1', port }],
    callbacks: {
      onText: () => {},
      onUnsupported: () => {},
      onTyping: () => {},
      onRecall: () => {},
      onAck: () => {},
      onReceipt: () => {},
      onReadReceipt: () => {},
      onProfile: () => {},
      onFileOffer: () => {},
      onFileOperate: () => {},
      onFileProgress: () => {},
      onFileReverse: () => {},
      onFolderOffer: () => {},
      onFolderOperate: () => {},
      onFolderReverse: () => {},
      onGroupInfo: () => {},
      onGroupUsers: () => {},
      onGroupMessage: () => {},
      onGroupRecall: () => {},
      onShareDownload: () => {},
      onShareDownloadFolder: () => {},
      onShareDownloadFolderRsp: () => {},
      onShareDownloadRsp: () => {},
      onRemindFile: () => {},
      onGroupReqInfo: () => {},
      onGroupInfoRsp: () => {},
      onGroupDismiss: () => {},
      onGroupExit: () => {},
      onGroupKick: () => {},
      onReady: () => {},
      onChangeInfo: () => {},
      onSendFailed: () => {},
      onState: () => {},
      onPeerLeft: () => {},
      onDiscovered: () => {},
      onActivity: () => {},
      onLog: () => {},
      onError: () => {},
      ...callbacks
    }
  }
}

function connectDatagram(connectId: number): Buffer {
  return encodeDatagram(0x0fff, 1, [
    {
      command: ENET_CMD_CONNECT | ENET_FLAG_ACK,
      channelId: 0xff,
      reliableSeq: 1,
      payload: buildConnectPayload(connectId)
    }
  ])
}

function disconnectDatagram(): Buffer {
  return encodeDatagram(1, 1, [
    { command: ENET_CMD_DISCONNECT, channelId: 0xff, reliableSeq: 0, payload: Buffer.alloc(4) }
  ])
}

// 模拟接收侧的 VERIFY_CONNECT：分配会话号并承载对端发来的 connectID
function verifyDatagram(connectId: number, sessionId: number): Buffer {
  return encodeDatagram(
    0,
    0x1111,
    [
      {
        command: ENET_CMD_VERIFY | ENET_FLAG_ACK,
        channelId: 0xff,
        reliableSeq: 1,
        payload: buildVerifyPayload(0, connectId, sessionId)
      }
    ],
    sessionId
  )
}

function reliableDatagram(seq: number, cmd: number, xml: string, sessionId: number): Buffer {
  return encodeDatagram(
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
    sessionId
  )
}

// 把对端发来的可靠命令逐条 ACK，模拟一个正常的 ENet 接收侧
function acknowledgePending(peer: FakePeer, port: number, sessionId: number): void {
  while (peer.received.length > 0) {
    const datagram = peer.received.shift()!
    const decoded = decodeDatagram(datagram)
    const command = decoded.commands[0]
    if (command === undefined || (command.command & ENET_FLAG_ACK) === 0) continue
    const sentTime = decoded.sentTime ?? 0
    peer.socket.send(
      encodeDatagram(
        1,
        sentTime,
        [
          {
            command: ENET_CMD_ACK,
            channelId: command.channelId,
            reliableSeq: command.reliableSeq,
            payload: buildAckPayload(command.reliableSeq, sentTime)
          }
        ],
        sessionId
      ),
      port,
      '127.0.0.1'
    )
  }
}

function isCommand(data: Buffer, command: number): boolean {
  return (data[4] & 0x7f) === command
}

async function waitFor<T>(probe: () => T | null, timeout = 2000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = probe()
    if (value !== null) return value
    if (Date.now() - started > timeout) throw new Error('等待私有通道事件超时')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('private service', () => {
  it('connects to a seeded endpoint with a CONNECT', async () => {
    const peer = await fakePeer()
    const service = new PrivateService(options(peer.port))
    await service.start()
    cleanups.push(() => void service.stop())
    const first = await waitFor(() => (peer.received.length > 0 ? peer.received[0] : null))
    const d = decodeDatagram(first)
    expect(d.commands[0].command).toBe(ENET_CMD_CONNECT | ENET_FLAG_ACK)
    expect(service.isReady('127.0.0.1')).toBe(false)
  })

  it('answers an inbound CONNECT and ignores malformed datagrams', async () => {
    const peer = await fakePeer()
    const service = new PrivateService({ ...options(peer.port), seeds: [] })
    await service.start()
    cleanups.push(() => void service.stop())
    peer.socket.send(Buffer.from('not a packet'), service.localEnetPort, '127.0.0.1')
    peer.socket.send(connectDatagram(0x1234), service.localEnetPort, '127.0.0.1')
    const verify = await waitFor(() => {
      const found = peer.received.find((d) => isCommand(d, ENET_CMD_VERIFY))
      return found ?? null
    })
    const d = decodeDatagram(verify)
    expect(d.commands[0].command).toBe(ENET_CMD_VERIFY | ENET_FLAG_ACK)
  })

  it('reports activity for datagrams belonging to a session', async () => {
    const peer = await fakePeer()
    const activity: string[] = []
    const service = new PrivateService({
      ...options(peer.port, { onActivity: (ip) => activity.push(ip) }),
      seeds: []
    })
    await service.start()
    cleanups.push(() => void service.stop())
    peer.socket.send(connectDatagram(0x1234), service.localEnetPort, '127.0.0.1')
    await waitFor(() => peer.received.find((d) => isCommand(d, ENET_CMD_VERIFY)) ?? null)
    expect(activity).toEqual([])
    peer.socket.send(connectDatagram(0x1234), service.localEnetPort, '127.0.0.1')
    await waitFor(() => (activity.length > 0 ? activity : null))
    expect(activity).toEqual(['127.0.0.1'])
  })

  it('dials a peer announced by a discovery beacon', async () => {
    const peer = await fakePeer()
    const beaconPort = await freeUdpPort()
    const service = new PrivateService({
      ...options(peer.port),
      beaconPort,
      seeds: []
    })
    await service.start()
    cleanups.push(() => void service.stop())
    peer.socket.send(
      encodeBeacon({
        type: 1,
        ip: '127.0.0.1',
        broadcast: '127.0.0.255',
        userId: '0123456789abcdef0123456789abcdef',
        peerId: Buffer.alloc(16, 2),
        enetPort: peer.port
      }),
      beaconPort,
      '127.0.0.1'
    )
    const first = await waitFor(
      () =>
        peer.received.find((data) => {
          try {
            return decodeDatagram(data).commands.some(
              (command) => (command.command & 0x7f) === ENET_CMD_CONNECT
            )
          } catch {
            return false
          }
        }) ?? null
    )
    const d = decodeDatagram(first)
    expect(d.commands[0].command).toBe(ENET_CMD_CONNECT | ENET_FLAG_ACK)
    expect(service.isReady('127.0.0.1')).toBe(false)

    const reply = peer.received
      .map((data) => decodeBeacon(data))
      .find((beacon) => beacon?.type === 2)
    expect(reply?.enetPort).toBe(service.localEnetPort)
    expect(reply?.userId).toBe('0123456789abcdef0123456789abcdef')
  })

  it('resolves simultaneous connects by port when both share an address', async () => {
    const [portA, portB] = await twoFreePorts()
    const a = new PrivateService({
      ...options(portB),
      enetPort: portA,
      seeds: [{ ip: '127.0.0.1', port: portB }]
    })
    const b = new PrivateService({
      ...options(portA),
      enetPort: portB,
      seeds: [{ ip: '127.0.0.1', port: portA }]
    })
    cleanups.push(
      () => void a.stop(),
      () => void b.stop()
    )
    await Promise.all([a.start(), b.start()])
    await waitFor(() => (a.isReady('127.0.0.1') && b.isReady('127.0.0.1') ? true : null), 5000)
    await Promise.all([a.stop(), b.stop()])
  })

  it('resolves simultaneous connects by address when they differ', async () => {
    const [portA, portB] = await twoFreePorts()
    const a = new PrivateService({
      ...options(portB),
      bindAddr: '127.0.0.1',
      localIp: '127.0.0.1',
      enetPort: portA,
      seeds: [{ ip: '127.0.0.2', port: portB }]
    })
    const b = new PrivateService({
      ...options(portA),
      bindAddr: '127.0.0.2',
      localIp: '127.0.0.2',
      enetPort: portB,
      seeds: [{ ip: '127.0.0.1', port: portA }]
    })
    cleanups.push(
      () => void a.stop(),
      () => void b.stop()
    )
    await Promise.all([a.start(), b.start()])
    await waitFor(() => (a.isReady('127.0.0.2') && b.isReady('127.0.0.1') ? true : null), 5000)
    await Promise.all([a.stop(), b.stop()])
  })

  it('takes over an inbound CONNECT when the local address is larger', async () => {
    const peer = await fakePeer()
    const service = new PrivateService({
      ...options(peer.port),
      localIp: '127.0.0.2',
      seeds: [{ ip: '127.0.0.1', port: peer.port }]
    })
    await service.start()
    cleanups.push(() => void service.stop())
    peer.socket.send(connectDatagram(0x1234), service.localEnetPort, '127.0.0.1')
    await waitFor(() => peer.received.find((d) => isCommand(d, ENET_CMD_VERIFY)) ?? null)
  })

  it('keeps its outgoing connect when the local address is smaller', async () => {
    const peer = await fakePeer(0, '127.0.0.2')
    const service = new PrivateService({
      ...options(peer.port),
      localIp: '127.0.0.1',
      seeds: [{ ip: '127.0.0.2', port: peer.port }]
    })
    await service.start()
    cleanups.push(() => void service.stop())
    peer.socket.send(connectDatagram(0x1234), service.localEnetPort, '127.0.0.1')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(peer.received.some((d) => isCommand(d, ENET_CMD_VERIFY))).toBe(false)
  })

  it('takes over an inbound CONNECT when the local port is larger', async () => {
    const [first, second] = await twoFreePorts()
    const peerPort = Math.min(first, second)
    const localPort = Math.max(first, second)
    const peer = await fakePeer(peerPort)
    const service = new PrivateService({
      ...options(peerPort),
      enetPort: localPort,
      seeds: [{ ip: '127.0.0.1', port: peerPort }]
    })
    await service.start()
    cleanups.push(() => void service.stop())
    peer.socket.send(connectDatagram(0x1234), service.localEnetPort, '127.0.0.1')
    await waitFor(() => peer.received.find((d) => isCommand(d, ENET_CMD_VERIFY)) ?? null)
  })

  it('keeps its outgoing connect when the local port is smaller', async () => {
    const [first, second] = await twoFreePorts()
    const peerPort = Math.max(first, second)
    const localPort = Math.min(first, second)
    const peer = await fakePeer(peerPort)
    const service = new PrivateService({
      ...options(peerPort),
      enetPort: localPort,
      seeds: [{ ip: '127.0.0.1', port: peerPort }]
    })
    await service.start()
    cleanups.push(() => void service.stop())
    peer.socket.send(connectDatagram(0x1234), service.localEnetPort, '127.0.0.1')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(peer.received.some((d) => isCommand(d, ENET_CMD_VERIFY))).toBe(false)
  })

  it('dials again when a closed session must send text', async () => {
    const peer = await fakePeer()
    const states: string[] = []
    const service = new PrivateService(
      options(peer.port, { onState: (_ip, state) => states.push(state) })
    )
    await service.start()
    cleanups.push(() => void service.stop())
    await waitFor(() => (peer.received.length > 0 ? peer.received[0] : null))
    peer.socket.send(disconnectDatagram(), service.localEnetPort, '127.0.0.1')
    await waitFor(() => (states.includes('closed') ? true : null))
    peer.received.length = 0
    expect(service.sendText('127.0.0.1', 11, '重连后发送')).toBe(false)
    const connect = await waitFor(
      () => peer.received.find((d) => isCommand(d, ENET_CMD_CONNECT)) ?? null
    )
    expect(decodeDatagram(connect).commands[0].command).toBe(ENET_CMD_CONNECT | ENET_FLAG_ACK)
  })

  it('rebuilds a ready session when the peer redials with a new connect id', async () => {
    const [portA, portB] = await twoFreePorts()
    const states: string[] = []
    const a = new PrivateService({
      ...options(portB, { onState: (_ip, state) => states.push(state) }),
      localIp: '127.0.0.2',
      bindAddr: '127.0.0.2',
      enetPort: portA,
      seeds: [{ ip: '127.0.0.1', port: portB }]
    })
    const b = new PrivateService({
      ...options(portA),
      localIp: '127.0.0.1',
      enetPort: portB,
      seeds: []
    })
    cleanups.push(
      () => void a.stop(),
      () => void b.stop()
    )
    await Promise.all([a.start(), b.start()])
    await waitFor(() => (a.isReady('127.0.0.1') ? true : null), 5000)
    const restarted = await fakePeer()
    restarted.socket.send(connectDatagram(0x9999), a.localEnetPort, '127.0.0.2')
    const verify = await waitFor(
      () => restarted.received.find((d) => isCommand(d, ENET_CMD_VERIFY)) ?? null
    )
    const decoded = decodeDatagram(verify)
    expect(decoded.commands[0].command).toBe(ENET_CMD_VERIFY | ENET_FLAG_ACK)
    expect(parseVerifyPayload(decoded.commands[0].payload).connectId).toBe(0x9999)
    // 旧会话被新连接替换时不能报下线，否则界面会在重新握手期间闪成离线
    expect(states).not.toContain('closed')
    expect(a.isReady('127.0.0.1')).toBe(false)
  })

  it('keeps a ready session when the same CONNECT is retransmitted', async () => {
    const [portA, portB] = await twoFreePorts()
    const restarted = await fakePeer(0, '127.0.0.2')
    const a = new PrivateService({
      ...options(portB),
      localIp: '127.0.0.2',
      bindAddr: '127.0.0.2',
      enetPort: portA,
      seeds: [{ ip: '127.0.0.1', port: portB }]
    })
    const b = new PrivateService({
      ...options(portA),
      localIp: '127.0.0.1',
      enetPort: portB,
      seeds: []
    })
    cleanups.push(
      () => void a.stop(),
      () => void b.stop()
    )
    await Promise.all([a.start(), b.start()])
    await waitFor(() => (b.isReady('127.0.0.2') ? true : null), 5000)
    const connectId = a.ensureSession('127.0.0.1')!.connectIdentifier
    restarted.socket.send(connectDatagram(connectId), b.localEnetPort, '127.0.0.1')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(restarted.received.some((d) => isCommand(d, ENET_CMD_VERIFY))).toBe(false)
    expect(b.isReady('127.0.0.2')).toBe(true)
  })

  it('merges the X_READY user id into a profile that arrives after it', async () => {
    const peer = await fakePeer()
    const peerUserId = '22222222222222222222222222222222'
    const profiles: Array<[string, string]> = []
    const texts: Array<[string, number, string]> = []
    const service = new PrivateService(
      options(peer.port, {
        onProfile: (ip, profile) => profiles.push([ip, profile.userId]),
        onText: (ip, msgId, text) => texts.push([ip, msgId, text])
      })
    )
    await service.start()
    cleanups.push(() => void service.stop())
    const sessionId = 2
    const connect = await waitFor(
      () => peer.received.find((d) => isCommand(d, ENET_CMD_CONNECT)) ?? null
    )
    const connectId = parseConnectPayload(decodeDatagram(connect).commands[0].payload).connectId
    peer.received.length = 0
    peer.socket.send(verifyDatagram(connectId, sessionId), service.localEnetPort, '127.0.0.1')
    await waitFor(() => (peer.received.length >= 2 ? true : null))
    acknowledgePending(peer, service.localEnetPort, sessionId)
    peer.socket.send(
      reliableDatagram(1, 1018, readyXml(peerUserId), sessionId),
      service.localEnetPort,
      '127.0.0.1'
    )
    await waitFor(() => (service.isReady('127.0.0.1') ? true : null))
    peer.socket.send(
      reliableDatagram(2, 1000, handshakeXml(testProfile, 'peer-user'), sessionId),
      service.localEnetPort,
      '127.0.0.1'
    )
    await waitFor(() => (profiles.length > 0 ? profiles : null))
    peer.socket.send(
      reliableDatagram(3, 1004, sendMsgXml(77, '先到的手势资料'), sessionId),
      service.localEnetPort,
      '127.0.0.1'
    )
    await waitFor(() => (texts.length > 0 ? texts : null))
    expect(profiles).toEqual([['127.0.0.1', peerUserId]])
    expect(texts).toEqual([['127.0.0.1', 77, '先到的手势资料']])
    acknowledgePending(peer, service.localEnetPort, sessionId)
  })

  it('persists offline messages before ACK and sends one 1023 after 1022', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lanpost-offline-flow-'))
    const db = openDatabase(join(dir, 'lanpost.db'))
    cleanups.push(() => {
      db.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })
    const peer = await fakePeer()
    const inserted: number[] = []
    const offlineDeletes: number[] = []
    const completed: number[] = []
    const notices: number[] = []
    const unsupported: number[] = []
    const inbox = new PrivateIncomingInbox(db, (_input, message) => {
      inserted.push(message.id)
      notices.push(message.id)
    })
    const service = new PrivateService(
      options(peer.port, {
        onText: (ip, msgId, text, _images, _segments, payloadId, offline) => {
          expect(offline).toBe(true)
          const message = inbox.receive({
            senderId: 'peer-user',
            peerKey: 'peer-user',
            peerName: '对端',
            text,
            remoteSeq: msgId,
            payloadId,
            meta: JSON.stringify({
              source: 'private',
              msgId: String(msgId),
              nwtPayloadId: payloadId
            })
          })
          service.ackReceivedText(ip, msgId)
          if (message === null) return
        },
        onOfflineSendCompleted: (_ip, type) => completed.push(type),
        onOfflineDelete: (_ip, type) => offlineDeletes.push(type),
        onUnsupported: (_ip, msgId) => unsupported.push(msgId)
      })
    )
    await service.start()
    cleanups.push(() => void service.stop())

    const sessionId = 2
    const connect = await waitFor(
      () => peer.received.find((d) => isCommand(d, ENET_CMD_CONNECT)) ?? null
    )
    const connectId = parseConnectPayload(decodeDatagram(connect).commands[0].payload).connectId
    peer.received.length = 0
    peer.socket.send(verifyDatagram(connectId, sessionId), service.localEnetPort, '127.0.0.1')
    await waitFor(() => (peer.received.length >= 2 ? true : null))
    acknowledgePending(peer, service.localEnetPort, sessionId)
    peer.socket.send(
      reliableDatagram(1, 1018, readyXml('peer'), sessionId),
      service.localEnetPort,
      '127.0.0.1'
    )
    peer.socket.send(
      reliableDatagram(2, 1000, handshakeXml(testProfile, 'peer-user'), sessionId),
      service.localEnetPort,
      '127.0.0.1'
    )
    await waitFor(() => (service.isReady('127.0.0.1') ? true : null))
    acknowledgePending(peer, service.localEnetPort, sessionId)
    peer.received.length = 0

    const appFrames = (): Array<{ cmd: number; xml: string }> => {
      const frames: Array<{ cmd: number; xml: string }> = []
      for (const data of peer.received) {
        const decoded = decodeDatagram(data)
        for (const command of decoded.commands) {
          if ((command.command & 0x7f) === ENET_CMD_SEND_RELIABLE) {
            frames.push(decodeFrame(parseReliablePayload(command.payload)))
          }
        }
      }
      return frames
    }
    const offlineXml = (msgId: number, payloadId: string): string =>
      sendMsgXml(msgId, '离线消息', payloadId)
        .replace('<MSG_TIME>0</MSG_TIME>', '<MSG_TIME>1790000000</MSG_TIME>')
        .replace('<OFFLINE>0</OFFLINE>', '<OFFLINE>1</OFFLINE>')

    peer.socket.send(
      reliableDatagram(3, 1004, offlineXml(201, 'offline-201'), sessionId),
      service.localEnetPort,
      '127.0.0.1'
    )
    peer.socket.send(
      reliableDatagram(4, 1004, offlineXml(201, 'offline-201'), sessionId),
      service.localEnetPort,
      '127.0.0.1'
    )
    const acks = await waitFor(() => {
      const frames = appFrames().filter((frame) => frame.cmd === 1005)
      return frames.length >= 2 ? frames : null
    })
    expect(acks.map((frame) => frame.xml)).toEqual([
      '<X_SEND_MSG_ACK docver="1"><MSG_ID>201</MSG_ID></X_SEND_MSG_ACK>',
      '<X_SEND_MSG_ACK docver="1"><MSG_ID>201</MSG_ID></X_SEND_MSG_ACK>'
    ])
    expect(appFrames().some((frame) => frame.cmd === 1023)).toBe(false)
    expect(db.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 1 })
    expect(db.prepare('SELECT unread FROM conversations').get()).toEqual({ unread: 1 })
    expect(inserted).toHaveLength(1)
    expect(notices).toHaveLength(1)
    expect(completed).toEqual([])
    expect(offlineDeletes).toEqual([])
    expect(unsupported).toEqual([])

    acknowledgePending(peer, service.localEnetPort, sessionId)
    peer.received.length = 0
    peer.socket.send(
      reliableDatagram(5, 1022, offlineSendCompletedXml(0), sessionId),
      service.localEnetPort,
      '127.0.0.1'
    )
    const deletes = await waitFor(() => {
      const frames = appFrames().filter((frame) => frame.cmd === 1023)
      return frames.length > 0 ? frames : null
    })
    expect(deletes.map((frame) => frame.xml)).toEqual([
      '<X_OFFLINE_DELETE docver="1"><TYPE>0</TYPE></X_OFFLINE_DELETE>'
    ])
    expect(completed).toEqual([0])
    expect(unsupported).toEqual([])

    peer.socket.send(
      reliableDatagram(6, 1023, offlineDeleteXml(0), sessionId),
      service.localEnetPort,
      '127.0.0.1'
    )
    await waitFor(() => (offlineDeletes.includes(0) ? true : null))
    expect(offlineDeletes).toEqual([0])
    expect(unsupported).toEqual([])
    acknowledgePending(peer, service.localEnetPort, sessionId)
  })

  it('reports discovered peers from beacons', async () => {
    const peer = await fakePeer()
    const beaconPort = await freeUdpPort()
    const discovered: Array<[string, string]> = []
    const service = new PrivateService({
      ...options(peer.port, {
        onDiscovered: (ip, userId) => discovered.push([ip, userId])
      }),
      beaconPort,
      seeds: []
    })
    await service.start()
    cleanups.push(() => void service.stop())
    peer.socket.send(
      encodeBeacon({
        type: 1,
        ip: '127.0.0.1',
        broadcast: '127.0.0.255',
        userId: 'peer-user',
        peerId: Buffer.alloc(16, 2),
        enetPort: peer.port
      }),
      beaconPort,
      '127.0.0.1'
    )
    await waitFor(() => (discovered.length > 0 ? discovered : null))
    expect(discovered[0]).toEqual(['127.0.0.1', 'peer-user'])
  })

  it('forced refresh replaces a session that never finished connecting', async () => {
    const peer = await fakePeer()
    const service = new PrivateService(options(peer.port))
    await service.start()
    cleanups.push(() => void service.stop())
    const first = await waitFor(
      () => peer.received.find((d) => isCommand(d, ENET_CMD_CONNECT)) ?? null
    )
    const firstId = parseConnectPayload(decodeDatagram(first).commands[0].payload).connectId
    peer.received.length = 0

    service.refresh()
    const second = await waitFor(
      () => peer.received.find((d) => isCommand(d, ENET_CMD_CONNECT)) ?? null
    )
    const secondId = parseConnectPayload(decodeDatagram(second).commands[0].payload).connectId
    expect(secondId).not.toBe(firstId)
  })

  it('redials a peer that keeps sending traffic for a session we no longer have', async () => {
    const peer = await fakePeer()
    const discovered: string[] = []
    const service = new PrivateService({
      ...options(peer.port, { onDiscovered: (ip) => discovered.push(ip) }),
      seeds: []
    })
    await service.start()
    cleanups.push(() => void service.stop())
    peer.received.length = 0

    peer.socket.send(
      reliableDatagram(1, 1004, sendMsgXml(5, '旧会话的心跳'), 2),
      service.localEnetPort,
      '127.0.0.1'
    )
    const connect = await waitFor(
      () => peer.received.find((d) => isCommand(d, ENET_CMD_CONNECT)) ?? null
    )
    expect(connect).not.toBeNull()
    expect(discovered).toContain('127.0.0.1')
  })

  it('backs off when a peer keeps dropping sessions before they become ready', async () => {
    const peer = await fakePeer()
    const states: string[] = []
    const service = new PrivateService({
      ...options(peer.port, { onState: (_ip, state) => states.push(state) }),
      seeds: [{ ip: '127.0.0.1', port: peer.port }]
    })
    await service.start()
    cleanups.push(() => void service.stop())
    await waitFor(() => (peer.received.length > 0 ? true : null))
    peer.received.length = 0

    peer.socket.send(disconnectDatagram(), service.localEnetPort, '127.0.0.1')
    await waitFor(() => (states.includes('closed') ? true : null), 3000)
    peer.received.length = 0
    peer.socket.send(
      reliableDatagram(1, 1004, sendMsgXml(5, '旧会话'), 2),
      service.localEnetPort,
      '127.0.0.1'
    )
    await waitFor(
      () => peer.received.find((data) => isCommand(data, ENET_CMD_CONNECT)) ?? null,
      3000
    )

    // 第二次立即断开后，重拨必须退避，不能对每个旧会话数据报都重新连接
    peer.socket.send(disconnectDatagram(), service.localEnetPort, '127.0.0.1')
    await waitFor(
      () => (states.filter((state) => state === 'closed').length >= 2 ? true : null),
      3000
    )
    peer.received.length = 0
    peer.socket.send(
      reliableDatagram(2, 1004, sendMsgXml(6, '旧会话'), 2),
      service.localEnetPort,
      '127.0.0.1'
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(peer.received.some((data) => isCommand(data, ENET_CMD_CONNECT))).toBe(false)
  })

  it('notifies the peer when a contact is dropped', async () => {
    const [portA, portB] = await twoFreePorts()
    const left: string[] = []
    const a = new PrivateService({
      ...options(portB),
      localIp: '127.0.0.2',
      bindAddr: '127.0.0.2',
      enetPort: portA,
      seeds: [{ ip: '127.0.0.1', port: portB }]
    })
    const b = new PrivateService({
      ...options(portA, { onPeerLeft: (ip) => left.push(ip) }),
      localIp: '127.0.0.1',
      enetPort: portB,
      seeds: []
    })
    cleanups.push(() => void b.stop())
    await Promise.all([a.start(), b.start()])
    await waitFor(() => (a.isReady('127.0.0.1') && b.isReady('127.0.0.2') ? true : null), 5000)

    a.dropPeer('127.0.0.1', true)
    await waitFor(() => (left.length > 0 ? left : null), 3000)
    expect(left).toEqual(['127.0.0.2'])
  })

  it('notifies the peer when a ready session stops', async () => {
    const [portA, portB] = await twoFreePorts()
    const left: string[] = []
    const closed: string[] = []
    const a = new PrivateService({
      ...options(portB),
      localIp: '127.0.0.2',
      bindAddr: '127.0.0.2',
      enetPort: portA,
      seeds: [{ ip: '127.0.0.1', port: portB }]
    })
    const b = new PrivateService({
      ...options(portA, {
        onPeerLeft: (ip) => left.push(ip),
        onState: (_ip, state) => closed.push(state)
      }),
      localIp: '127.0.0.1',
      enetPort: portB,
      seeds: []
    })
    cleanups.push(() => void b.stop())
    await Promise.all([a.start(), b.start()])
    await waitFor(() => (a.isReady('127.0.0.1') && b.isReady('127.0.0.2') ? true : null), 5000)

    await a.stop()
    await waitFor(() => (left.length > 0 || closed.includes('closed') ? true : null), 3000)
    expect(left).toEqual(['127.0.0.2'])
  })

  it('rejects an invalid local address before binding', async () => {
    const port = await freeUdpPort()
    const service = new PrivateService({
      ...options(port),
      localIp: 'not-an-ip',
      enetPort: port,
      seeds: []
    })
    await expect(service.start()).rejects.toThrow('本机地址格式错误')
    expect(service.localEnetPort).toBe(0)
    const probe = createSocket('udp4')
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.bind(port, '127.0.0.1', resolve)
    })
    cleanups.push(() => probe.close())
  })
})
