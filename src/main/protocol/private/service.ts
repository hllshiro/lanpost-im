import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'
import { networkInterfaces } from 'node:os'
import { decodeBeacon, encodeBeacon } from './beacon'
import { COMMAND_MASK, ENET_CMD_CONNECT, decodeDatagram, parseConnectPayload } from './enet'
import type {
  PrivateCardNode,
  PrivateContentSegment,
  PrivateFileOffer,
  PrivateFolderOffer,
  PrivateGroupFileRef,
  PrivateGroupInfo,
  PrivateGroupMember,
  PrivateImageRef,
  PrivateProfile,
  ReadReceiptKind,
  RemoteProfile
} from './messages'
import { PrivateSession, type SessionCallbacks, type SessionState } from './session'
import { isPrivateUserId } from '../../../shared/private-id'

const DEFAULT_ENET_PORT = 9012
const PUMP_INTERVAL_MS = 200
const DISCOVERY_BEACON_TYPES = [1, 2]
// 会话超过这个时间还没就绪就允许被新的发现报文或手动刷新替换
const SESSION_REPLACE_MS = 8000
// 同一个地址两次主动重拨之间的最小间隔
const REDIAL_INTERVAL_MS = 3000
// 连续握手失败时的最大退避时间
const MAX_REDIAL_BACKOFF_MS = 60_000

export interface PrivateServiceOptions {
  identity: { userId: string; peerId: Buffer }
  profile: PrivateProfile
  bindAddr: string
  beaconPort: number
  enetPort: number
  localIp?: string
  seeds: Array<{ ip: string; port?: number }>
  // 本机私有文件通道的 TCP 监听端口，写进 X_HANDSHARK 的 NET 节点
  filePort?: number
  // 本机私有文件夹通道的 TCP 监听端口，写进 X_HANDSHARK 的 NET 节点
  folderPort?: number
  // 9011 通告间隔；0 或未设置时使用 30 秒
  broadcastIntervalMs?: number
  callbacks: {
    onText(
      ip: string,
      msgId: number,
      text: string,
      images: PrivateImageRef[],
      segments: PrivateContentSegment[],
      payloadId: string,
      offline: boolean,
      receiptRequest?: ReadReceiptKind
    ): void
    onUnsupported(ip: string, msgId: number): void
    // 正在输入：type=0 表示开始输入，对端负责超时收起
    onTyping(ip: string, type: number): void
    // 对端一轮离线队列发送完成，已回 1023 删除确认
    onOfflineSendCompleted?(ip: string, type: number): void
    // 对端确认删除我方离线队列记录；当前没有离线发送队列时也明确回调
    onOfflineDelete?(ip: string, type: number): void
    // 对端撤回消息，targetId 是被撤回消息的载荷编号
    onRecall(ip: string, msgId: number, targetId: string): void
    onAck(ip: string, msgId: number): void
    onReceipt(ip: string, msgId: number): void
    onReadReceipt(ip: string, text: string): void
    // 对端的 X_HANDSHARK 解析出新资料时触发，与状态推进无关
    onProfile(
      ip: string,
      profile: RemoteProfile,
      filePort: number,
      reversePort: number,
      folderPort: number,
      folderReversePort: number
    ): void
    onFileOffer(ip: string, offer: PrivateFileOffer): void
    onFileOperate(ip: string, cmd: number, taskId: string, op: number): void
    onFileProgress(ip: string, taskId: string, totalSize: number, recvdSize: number): void
    onFileReverse(ip: string, taskId: string): void
    onFolderOffer(ip: string, offer: PrivateFolderOffer): void
    onFolderOperate(ip: string, cmd: number, taskId: string, op: number): void
    onFolderReverse(ip: string, taskId: string): void
    onGroupInfo(ip: string, info: PrivateGroupInfo): void
    onGroupUsers(ip: string, info: PrivateGroupInfo, members: PrivateGroupMember[]): void
    onGroupMessage(
      ip: string,
      groupId: string,
      msgId: number,
      text: string,
      images: PrivateImageRef[],
      files: PrivateGroupFileRef[],
      segments: PrivateContentSegment[],
      payloadId: string
    ): void
    onGroupRecall(ip: string, groupId: string, msgId: number, targetId: string): void
    onGroupReqInfo(ip: string, groupId: string): void
    onGroupInfoRsp(ip: string, ret: number, groupId: string, info: PrivateGroupInfo | null): void
    onGroupDismiss(ip: string, groupId: string): void
    onGroupExit(ip: string, groupId: string): void
    onGroupKick(ip: string, groupId: string): void
    onShareDownload(ip: string, reqId: number, shareId: string): void
    onShareDownloadFolder(ip: string, reqId: number, shareId: string, channelId: string): void
    onShareDownloadFolderRsp(ip: string, reqId: number, err: number, channelId: string): void
    onShareDownloadRsp(
      ip: string,
      reqId: number,
      err: number,
      fileId: number,
      fileSize: number,
      lastModify: string
    ): void
    onRemindFile(ip: string, groupId: string, name: string, size: number, folder: boolean): void
    onReady(ip: string, userId: string): void
    // 对端改了资料或头像
    onChangeInfo(ip: string, profile: RemoteProfile): void
    // 对端通过 X_CHANGE_STATUS 更新在线状态
    onStatus?(ip: string, status: number): void
    // 已经交给 ENet 的文字重传耗尽，本条消息没有送达
    onSendFailed(ip: string, msgId: number): void
    onState(ip: string, state: SessionState, profile: RemoteProfile | null): void
    // 对端主动退出（DISCONNECT 或 X_QUIT），不是超时或网络错误
    onPeerLeft(ip: string): void
    // 收到对方的 9011 发现通告；不保证 ENet 会话已经就绪
    onDiscovered(ip: string, userId: string): void
    // 收到属于某个会话的数据报时先触发，调用方用它刷新联系人活跃时间
    onActivity(ip: string): void
    onLog(message: string): void
    onError(error: Error): void
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function detectLocalIp(): string {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return '0.0.0.0'
}

// 返回 CONNECT 命令里的 connectID；数据报里没有 CONNECT 或无法解析时返回 null
function connectIdOf(data: Buffer): number | null {
  for (const command of decodeDatagram(data).commands) {
    if ((command.command & COMMAND_MASK) === ENET_CMD_CONNECT) {
      return parseConnectPayload(command.payload).connectId
    }
  }
  return null
}

function isValidIpv4(ip: string): boolean {
  const parts = ip.split('.')
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

// 四段点分十进制按数值比较，避免 "10.0.0.10" 与 "10.0.0.9" 之类的字符串误判
function ipToNumber(ip: string): number {
  return ip.split('.').reduce((value, part) => value * 256 + Number(part), 0)
}

function subnetBroadcastOf(ip: string, netmask?: string): string {
  const parts = ip.split('.').map(Number)
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return '255.255.255.255'
  }
  if (netmask === undefined) {
    return `${parts[0]}.${parts[1]}.${parts[2]}.255`
  }
  const mask = netmask.split('.').map(Number)
  if (mask.length !== 4) return `${parts[0]}.${parts[1]}.${parts[2]}.255`
  return parts.map((part, index) => part | (~mask[index]! & 0xff)).join('.')
}

function announceTargets(): string[] {
  const targets = new Set<string>(['255.255.255.255'])
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      targets.add(subnetBroadcastOf(entry.address, entry.netmask))
    }
  }
  return [...targets]
}

function bindSocket(socket: Socket, port: number, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      socket.off('error', onError)
      reject(error)
    }
    socket.once('error', onError)
    socket.bind(port, address, () => {
      socket.off('error', onError)
      resolve()
    })
  })
}

function closeSocket(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    socket.close(() => resolve())
  })
}

export class PrivateService {
  private readonly options: PrivateServiceOptions
  private profile: PrivateProfile
  private localIp = ''
  private enet: Socket | null = null
  private discovery: Socket | null = null
  private pumpTimer: ReturnType<typeof setInterval> | null = null
  private announceTimer: ReturnType<typeof setInterval> | null = null
  private boundEnetPort = 0
  private running = false
  // 键是远端 IP；同一 IP 只保留一个会话，对端 ENet 端口记录在 peerPorts 里供建立会话与同时发起比较使用
  private readonly sessions = new Map<string, PrivateSession>()
  private readonly peerPorts = new Map<string, number>()
  private readonly peerProfiles = new Map<string, RemoteProfile>()
  // 对端在 X_READY 里公布的 32 位用户号；群成员靠它对上号
  private readonly peerUserIds = new Map<string, string>()
  // 对端 X_HANDSHARK 里公布的私有文件通道 TCP 端口
  private readonly peerFilePorts = new Map<string, number>()
  private readonly peerReversePorts = new Map<string, number>()
  private readonly peerFolderPorts = new Map<string, number>()
  private readonly peerFolderReversePorts = new Map<string, number>()
  private readonly sessionCreatedAt = new Map<string, number>()
  private readonly lastDialAt = new Map<string, number>()
  // 连续握手失败的退避时间，成功后清空；避免对端反复 DISCONNECT 时形成连接风暴
  private readonly dialBackoff = new Map<string, number>()
  private readonly readySessions = new Set<string>()
  private readonly unknownLogAt = new Map<string, number>()
  // 对端主动退出后的短暂抑制：迟到的旧会话数据报不能把刚下线的联系人又点亮
  private readonly recentlyLeft = new Map<string, number>()

  constructor(options: PrivateServiceOptions) {
    this.options = options
    this.profile = options.profile
  }

  get localEnetPort(): number {
    return this.boundEnetPort
  }

  get localAddress(): string {
    return this.localIp
  }

  // 向局域网广播 9011 通告；真实内网通客户端用 type 1 ANNOUNCE 发现彼此
  announce(): void {
    const socket = this.discovery
    if (socket === null || this.boundEnetPort <= 0 || this.options.beaconPort <= 0) return
    const beacon = encodeBeacon({
      type: 1,
      ip: '0.0.0.0',
      broadcast: this.localIp === '0.0.0.0' ? '255.255.255.255' : subnetBroadcastOf(this.localIp),
      userId: this.options.identity.userId,
      peerId: this.options.identity.peerId,
      enetPort: this.boundEnetPort,
      beaconPort: this.options.beaconPort
    })
    socket.setBroadcast(true)
    for (const target of announceTargets()) {
      socket.send(beacon, this.options.beaconPort, target, (error) => {
        if (error !== null) this.log(`发送发现通告到 ${target} 失败: ${error.message}`)
      })
    }
  }

  // 手动刷新：重新广播通告，并强制重拨所有已知地址；没就绪的会话直接重建
  refresh(extraPeers: Array<{ ip: string; port?: number }> = []): void {
    this.announce()
    const targets = new Map<string, number>()
    for (const [ip, port] of this.peerPorts) targets.set(ip, port)
    for (const seed of this.options.seeds) {
      if (!targets.has(seed.ip)) targets.set(seed.ip, seed.port ?? DEFAULT_ENET_PORT)
    }
    for (const peer of extraPeers) {
      if (peer.ip !== '' && !targets.has(peer.ip)) {
        targets.set(peer.ip, peer.port ?? this.peerPorts.get(peer.ip) ?? DEFAULT_ENET_PORT)
      }
    }
    for (const [ip, port] of targets) {
      const existing = this.sessions.get(ip)
      if (existing !== undefined && existing.state === 'ready') continue
      // 手动刷新重置退避，允许立即重连
      this.lastDialAt.delete(ip)
      this.dialBackoff.delete(ip)
      this.peerPorts.set(ip, port)
      // 先建好新会话再关旧的，旧会话的关闭回调不会把新会话标成离线
      const replacement = this.createSession('client', ip, port)
      existing?.closeSilently()
      replacement?.start()
    }
  }

  // 会话异常断开后重拨；连续失败按 3/6/12/24/48/60 秒退避
  redial(ip: string): boolean {
    const existing = this.sessions.get(ip)
    if (existing !== undefined && existing.state === 'ready') return false
    const now = Date.now()
    if (existing !== undefined) {
      const started = this.sessionCreatedAt.get(ip) ?? 0
      if (now - started < SESSION_REPLACE_MS) return false
    }
    const backoff = this.dialBackoff.get(ip) ?? REDIAL_INTERVAL_MS
    if (now - (this.lastDialAt.get(ip) ?? 0) < backoff) return false
    const port = this.peerPorts.get(ip)
    if (port === undefined) return false
    this.lastDialAt.set(ip, now)
    // 先建新会话再关旧会话，避免旧会话的关闭事件把新会话标成离线
    const session = this.createSession('client', ip, port)
    existing?.closeSilently()
    session?.start()
    return session !== null
  }

  // 删除联系人/合并联系人时断开与它的会话；notify=true 时发 DISCONNECT 让对方立刻释放旧会话
  dropPeer(ip: string, notify = false): void {
    const session = this.sessions.get(ip)
    if (session !== undefined) {
      this.sessions.delete(ip)
      if (notify) session.close()
      else session.closeSilently()
    }
    this.peerProfiles.delete(ip)
    this.peerUserIds.delete(ip)
    this.peerFilePorts.delete(ip)
    this.peerReversePorts.delete(ip)
    this.peerFolderPorts.delete(ip)
    this.peerFolderReversePorts.delete(ip)
    this.sessionCreatedAt.delete(ip)
    this.lastDialAt.delete(ip)
    this.dialBackoff.delete(ip)
    this.readySessions.delete(ip)
    this.recentlyLeft.delete(ip)
    this.unknownLogAt.delete(ip)
  }

  private replyAnnounce(rinfo: RemoteInfo): void {
    const socket = this.discovery
    if (socket === null || this.boundEnetPort <= 0) return
    const beacon = encodeBeacon({
      type: 2,
      ip: '0.0.0.0',
      broadcast: this.localIp === '0.0.0.0' ? '255.255.255.255' : subnetBroadcastOf(this.localIp),
      userId: this.options.identity.userId,
      peerId: this.options.identity.peerId,
      enetPort: this.boundEnetPort,
      beaconPort: this.options.beaconPort
    })
    socket.send(beacon, rinfo.port, rinfo.address, (error) => {
      if (error !== null) {
        this.log(`回复发现通告到 ${rinfo.address}:${rinfo.port} 失败: ${error.message}`)
      }
    })
  }

  async start(): Promise<void> {
    if (this.running) {
      throw new Error('私有通道服务已经启动')
    }
    this.localIp = this.options.localIp ?? detectLocalIp()
    if (!isValidIpv4(this.localIp)) {
      throw new Error(`本机地址格式错误: ${this.localIp}`)
    }

    let enet = createSocket('udp4')
    try {
      await bindSocket(enet, this.options.enetPort, this.options.bindAddr)
    } catch (error) {
      enet.close()
      if (this.options.enetPort === 0) throw error
      this.log(`ENet 端口 ${this.options.enetPort} 绑定失败，改用临时端口: ${describeError(error)}`)
      enet = createSocket('udp4')
      await bindSocket(enet, 0, this.options.bindAddr)
    }
    this.boundEnetPort = enet.address().port
    enet.on('message', (data, rinfo) => this.handleEnetMessage(data, rinfo))
    enet.on('error', (error) => this.reportError(error))
    this.enet = enet

    if (this.options.beaconPort > 0) {
      const discovery = createSocket('udp4')
      let bound = true
      try {
        await bindSocket(discovery, this.options.beaconPort, this.options.bindAddr)
      } catch (error) {
        bound = false
        this.log(
          `发现端口 ${this.options.beaconPort} 绑定失败，私有通道只走种子与对端主动连接: ${describeError(error)}`
        )
      }
      if (bound) {
        discovery.on('message', (data, rinfo) => this.handleBeaconMessage(data, rinfo))
        discovery.on('error', (error) => this.reportError(error))
        this.discovery = discovery
      } else {
        discovery.close()
      }
    }

    for (const seed of this.options.seeds) {
      if (this.sessions.has(seed.ip)) continue
      const port = seed.port ?? DEFAULT_ENET_PORT
      this.createSession('client', seed.ip, port)?.start()
    }

    this.pumpTimer = setInterval(() => this.pump(), PUMP_INTERVAL_MS)
    this.running = true
    this.announce()
    const interval = this.options.broadcastIntervalMs ?? 30_000
    if (interval > 0) {
      this.announceTimer = setInterval(() => this.announce(), interval)
      this.announceTimer.unref()
    }
  }

  async stop(): Promise<void> {
    if (this.pumpTimer !== null) {
      clearInterval(this.pumpTimer)
      this.pumpTimer = null
    }
    if (this.announceTimer !== null) {
      clearInterval(this.announceTimer)
      this.announceTimer = null
    }
    const closing: Array<Promise<void>> = []
    const sessions = Array.from(this.sessions.values())
    this.sessions.clear()
    this.running = false
    for (const session of sessions) {
      session.close()
    }
    const enet = this.enet
    const discovery = this.discovery
    this.enet = null
    this.discovery = null
    // session.close() 已经把 DISCONNECT 交给 UDP 发送队列；socket 立刻关闭会把队列丢掉
    if (enet !== null) {
      await new Promise<void>((resolve) => setTimeout(resolve, 30))
      closing.push(closeSocket(enet))
    }
    if (discovery !== null) closing.push(closeSocket(discovery))
    await Promise.all(closing)
  }

  sendTyping(ip: string): boolean {
    const session = this.sessions.get(ip)
    return session !== undefined && session.state === 'ready' ? session.sendTyping() : false
  }

  sendRecall(ip: string, msgId: number, targetId: string, originalJson = ''): boolean {
    const session = this.sessions.get(ip)
    return session !== undefined && session.state === 'ready'
      ? session.sendRecall(msgId, targetId, originalJson)
      : false
  }

  sendText(
    ip: string,
    msgId: number,
    text: string,
    payloadId?: string,
    requestReceipt = false
  ): boolean {
    const session = this.ensureSession(ip)
    if (session === null) return false
    return session.sendText(msgId, text, payloadId, requestReceipt)
  }

  ackReceivedText(ip: string, msgId: number): boolean {
    const session = this.sessions.get(ip)
    if (session === undefined || session.state !== 'ready') return false
    session.ackText(msgId)
    return true
  }

  // 会话缺失、已关闭或长时间没就绪时补一次客户端发起，避免对端重启后通道一直空着
  ensureSession(ip: string): PrivateSession | null {
    const existing = this.sessions.get(ip)
    if (existing !== undefined && existing.state !== 'closed') {
      if (existing.state === 'ready') return existing
      const started = this.sessionCreatedAt.get(ip) ?? 0
      if (Date.now() - started < SESSION_REPLACE_MS) return existing
    }
    const now = Date.now()
    const backoff = this.dialBackoff.get(ip) ?? REDIAL_INTERVAL_MS
    if (now - (this.lastDialAt.get(ip) ?? 0) < backoff) return null
    const port = this.peerPorts.get(ip)
    if (port === undefined) return null
    this.lastDialAt.set(ip, now)
    const session = this.createSession('client', ip, port)
    existing?.closeSilently()
    session?.start()
    return session
  }

  sendReceipt(ip: string, msgId: number): boolean {
    const session = this.sessions.get(ip)
    if (session === undefined) {
      this.log(`没有到 ${ip} 的私有会话，无法发送已读回执 ${msgId}`)
      return false
    }
    return session.sendReceipt(msgId)
  }

  sendReadReceipt(ip: string, msgId: number, text: string, payloadId?: string): boolean {
    const session = this.sessions.get(ip)
    if (session === undefined) {
      this.log(`没有到 ${ip} 的私有会话，无法发送已读回执 ${msgId}`)
      return false
    }
    return session.sendReadReceipt(msgId, text, payloadId)
  }

  sendFileOffer(
    ip: string,
    input: { taskId: string; fileId: number; name: string; size: number; lastModify: string }
  ): boolean {
    return this.sessions.get(ip)?.sendFileOffer(input) ?? false
  }

  sendFolderOffer(
    ip: string,
    input: { taskId: string; name: string; size: number; maxItemPath: number; maxItemSize: number }
  ): boolean {
    return this.sessions.get(ip)?.sendFolderOffer(input) ?? false
  }

  sendOperateSendFile(ip: string, taskId: string, op: number): void {
    this.sessions.get(ip)?.sendOperateSendFile(taskId, op)
  }

  sendOperateRecvFile(ip: string, taskId: string, op: number): void {
    this.sessions.get(ip)?.sendOperateRecvFile(taskId, op)
  }

  sendOperateSendFolder(ip: string, taskId: string, op: number): void {
    this.sessions.get(ip)?.sendOperateSendFolder(taskId, op)
  }

  sendOperateRecvFolder(ip: string, taskId: string, op: number): void {
    this.sessions.get(ip)?.sendOperateRecvFolder(taskId, op)
  }

  sendReverseFolderReq(ip: string, taskId: string): void {
    this.sessions.get(ip)?.sendReverseFolderReq(taskId)
  }

  sendGroupMessage(
    ip: string,
    groupId: string,
    msgId: number,
    text: string,
    payloadId?: string
  ): boolean {
    return this.sessions.get(ip)?.sendGroupMessage(groupId, msgId, text, payloadId) ?? false
  }

  sendGroupRecall(
    ip: string,
    groupId: string,
    msgId: number,
    targetId: string,
    originalJson = ''
  ): boolean {
    return this.sessions.get(ip)?.sendGroupRecall(groupId, msgId, targetId, originalJson) ?? false
  }

  sendGroupPushUser(ip: string, info: PrivateGroupInfo, members: PrivateGroupMember[]): boolean {
    return this.sessions.get(ip)?.sendGroupPushUser(info, members) ?? false
  }

  sendGroupPushInfo(ip: string, info: PrivateGroupInfo): boolean {
    return this.sessions.get(ip)?.sendGroupPushInfo(info) ?? false
  }

  sendGroupImage(
    ip: string,
    groupId: string,
    msgId: number,
    values: string[],
    text = '',
    payloadId?: string
  ): boolean {
    return this.sessions.get(ip)?.sendGroupImage(groupId, msgId, values, text, payloadId) ?? false
  }

  sendGroupFile(
    ip: string,
    input: {
      groupId: string
      msgId: number
      shareId: string
      size: number
      path: string
      folder: boolean
      payloadId?: string
    }
  ): boolean {
    return this.sessions.get(ip)?.sendGroupFile(input) ?? false
  }

  sendShareDownload(ip: string, reqId: number, shareId: string): boolean {
    return this.sessions.get(ip)?.sendShareDownload(reqId, shareId) ?? false
  }

  sendShareDownloadRsp(
    ip: string,
    reqId: number,
    fileId: number,
    fileSize: number,
    lastModify: string
  ): boolean {
    return this.sessions.get(ip)?.sendShareDownloadRsp(reqId, fileId, fileSize, lastModify) ?? false
  }

  sendShareDownloadFolder(ip: string, reqId: number, shareId: string, channelId: string): boolean {
    return this.sessions.get(ip)?.sendShareDownloadFolder(reqId, shareId, channelId) ?? false
  }

  sendShareDownloadFolderRsp(ip: string, reqId: number, channelId: string, err: number): boolean {
    return this.sessions.get(ip)?.sendShareDownloadFolderRsp(reqId, channelId, err) ?? false
  }

  sendRemindFile(
    ip: string,
    groupId: string,
    size: number,
    name: string,
    folder: boolean
  ): boolean {
    return this.sessions.get(ip)?.sendRemindFile(groupId, size, name, folder) ?? false
  }

  sendGroupInfoRsp(ip: string, info: PrivateGroupInfo): boolean {
    return this.sessions.get(ip)?.sendGroupInfoRsp(info) ?? false
  }

  sendGroupExit(ip: string, groupId: string): boolean {
    return this.sessions.get(ip)?.sendGroupExit(groupId) ?? false
  }

  sendGroupReqInfo(ip: string, groupId: string): boolean {
    return this.sessions.get(ip)?.sendGroupReqInfo(groupId) ?? false
  }

  sendGroupDismiss(ip: string, groupId: string): boolean {
    return this.sessions.get(ip)?.sendGroupDismiss(groupId) ?? false
  }

  sendGroupKick(ip: string, groupId: string): boolean {
    return this.sessions.get(ip)?.sendGroupKick(groupId) ?? false
  }

  // 按用户号找对端的 IP，群发消息要按成员的用户号逐个投递
  peerIpByUserId(userId: string): string | null {
    for (const [ip, readyId] of this.peerUserIds) {
      if (readyId === userId) return ip
    }
    for (const [ip, profile] of this.peerProfiles) {
      if (profile.userId === userId) return ip
    }
    return null
  }

  sendProgressRecvFile(
    ip: string,
    taskId: string,
    totalSize: number,
    recvdSize: number,
    speed = '未知速度，剩余时间: 未知'
  ): void {
    this.sessions.get(ip)?.sendProgressRecvFile(taskId, totalSize, recvdSize, speed)
  }

  sendReverseFileReq(ip: string, taskId: string): void {
    this.sessions.get(ip)?.sendReverseFileReq(taskId)
  }

  sendRetrieveImages(ip: string, msgId: number, refs: PrivateImageRef[]): void {
    this.sessions.get(ip)?.sendRetrieveImages(msgId, refs)
  }

  sendImageCard(
    ip: string,
    msgId: number,
    values: string[],
    text = '',
    payloadId?: string
  ): boolean {
    return this.sessions.get(ip)?.sendImageCard(msgId, values, text, payloadId) ?? false
  }

  sendRichCard(ip: string, msgId: number, nodes: PrivateCardNode[]): boolean {
    return this.sessions.get(ip)?.sendRichCard(msgId, nodes) ?? false
  }

  sendGroupRichCard(ip: string, groupId: string, msgId: number, nodes: PrivateCardNode[]): boolean {
    return this.sessions.get(ip)?.sendGroupRichCard(groupId, msgId, nodes) ?? false
  }

  // 对端公布的文件通道端口；0 表示没收到或没公布
  peerFilePort(ip: string): number {
    return this.peerFilePorts.get(ip) ?? 0
  }

  peerPort(ip: string): number | undefined {
    return this.peerPorts.get(ip)
  }

  // 对端公布的反向文件端口，直连不通时发送方按它反过来连接
  peerReversePort(ip: string): number {
    return this.peerReversePorts.get(ip) ?? 0
  }

  // 对端公布的文件夹通道端口；0 表示对端不接收文件夹
  peerFolderPort(ip: string): number {
    return this.peerFolderPorts.get(ip) ?? 0
  }

  peerFolderReversePort(ip: string): number {
    return this.peerFolderReversePorts.get(ip) ?? 0
  }

  peerUserId(ip: string): string {
    const readyId = this.peerUserIds.get(ip)
    if (readyId !== undefined) return readyId
    return this.peerProfiles.get(ip)?.userId ?? ''
  }

  isReady(ip: string): boolean {
    return this.sessions.get(ip)?.state === 'ready'
  }

  // 手动刷新时主动探活：给已就绪会话发心跳，返回是否真的发出
  probe(ip: string): boolean {
    return this.sessions.get(ip)?.probe() ?? false
  }

  // 最后一次收到该对端任何数据报的时间；0 表示没有会话
  lastInboundAt(ip: string): number {
    return this.sessions.get(ip)?.lastInbound() ?? 0
  }

  updateProfile(profile: PrivateProfile): void {
    this.profile = profile
  }

  // 改头像或资料后广播给所有已就绪的对端
  broadcastChangeInfo(): void {
    for (const session of this.sessions.values()) {
      session.sendChangeInfo(this.profile)
    }
  }

  broadcastChangeStatus(status: number): void {
    for (const session of this.sessions.values()) {
      session.sendChangeStatus(status)
    }
  }

  private pump(): void {
    for (const session of Array.from(this.sessions.values())) {
      session.pump()
    }
  }

  private handleEnetMessage(data: Buffer, rinfo: RemoteInfo): void {
    // 会话存在时每个入站数据报都算活跃，心跳和重传都包括在内
    if (this.sessions.has(rinfo.address)) {
      this.options.callbacks.onActivity(rinfo.address)
    }
    const existing = this.sessions.get(rinfo.address)
    const connectId = this.readConnectId(data, rinfo)
    if (existing !== undefined && connectId === null) {
      existing.receive(data)
      return
    }
    if (existing !== undefined && existing.state === 'connecting') {
      // 双方同时发起时按确定性规则只保留一个方向：本机地址更大的一方接管接收侧，
      // 另一方忽略这条 CONNECT，继续等待对端应答自己的出站连接
      if (!this.shouldTakeOver(rinfo.address, rinfo.port)) {
        this.log(`与 ${rinfo.address} 同时发起连接，本端保留出站会话，忽略对方 CONNECT`)
        return
      }
      const replacement = this.createSession('server', rinfo.address, rinfo.port)
      existing.closeSilently()
      replacement?.receive(data)
      return
    }
    if (existing !== undefined) {
      // 对端重发同一条 CONNECT 不等于重连：会话已就绪时不再重建，避免打乱双方序号
      if (existing.connectIdentifier === connectId) {
        existing.receive(data)
        return
      }
      if (!this.shouldTakeOver(rinfo.address, rinfo.port)) {
        this.log(
          `对端 ${rinfo.address} 用新的连接标识 ${connectId} 重新连接，本端按规则保留现有会话，忽略`
        )
        return
      }
      this.log(`对端 ${rinfo.address} 用新的连接标识 ${connectId} 重新连接，重建会话`)
      const replacement = this.createSession('server', rinfo.address, rinfo.port)
      existing.closeSilently()
      replacement?.receive(data)
      return
    }
    if (connectId === null) {
      this.recoverUnknownPeer(data, rinfo)
      return
    }
    this.createSession('server', rinfo.address, rinfo.port)?.receive(data)
  }

  // 收到未知会话的数据报：可能对端还保留着旧会话并持续发心跳。把它当作在线证据，
  // 用数据报源端口（对端 ENet 监听端口）重新发起连接，不能只丢掉了事
  private recoverUnknownPeer(data: Buffer, rinfo: RemoteInfo): void {
    try {
      const { commands } = decodeDatagram(data)
      if (commands.length === 0) return
    } catch (error) {
      this.log(`忽略来自未知对端 ${rinfo.address}:${rinfo.port} 的数据报: ${describeError(error)}`)
      return
    }
    const ip = rinfo.address
    const now = Date.now()
    // 对端刚主动退出，迟到的旧会话数据报（例如排在 DISCONNECT 后面的 X_QUIT）不再回拨
    if (now - (this.recentlyLeft.get(ip) ?? 0) < 10_000) return
    if (now - (this.unknownLogAt.get(ip) ?? 0) >= 5000) {
      this.unknownLogAt.set(ip, now)
      this.log(`对端 ${ip}:${rinfo.port} 仍在使用旧会话，重新发起连接`)
    }
    this.options.callbacks.onDiscovered(ip, '')
    this.peerPorts.set(ip, rinfo.port)
    // 遵守重拨退避，不能每收到一个旧会话数据报就重新连一次
    this.redial(ip)
  }

  private readConnectId(data: Buffer, rinfo: RemoteInfo): number | null {
    try {
      return connectIdOf(data)
    } catch (error) {
      if (!this.sessions.has(rinfo.address)) {
        this.log(
          `忽略来自 ${rinfo.address}:${rinfo.port} 的无法解析数据报: ${describeError(error)}`
        )
      }
      return null
    }
  }

  private shouldTakeOver(remoteIp: string, remotePort: number): boolean {
    const local = ipToNumber(this.localIp)
    const remote = ipToNumber(remoteIp)
    if (local !== remote) return local > remote
    return this.boundEnetPort > remotePort
  }

  private handleBeaconMessage(data: Buffer, rinfo: RemoteInfo): void {
    const beacon = decodeBeacon(data)
    if (beacon === null) {
      this.log(`忽略来自 ${rinfo.address}:${rinfo.port} 的非法发现报文`)
      return
    }
    if (!DISCOVERY_BEACON_TYPES.includes(beacon.type) || beacon.enetPort <= 0) return
    // 自己发出的通告会回到本机；按用户号与源端口识别，避免把本机当成对端
    if (beacon.userId === this.options.identity.userId && rinfo.port === this.options.beaconPort) {
      return
    }
    const ip = rinfo.address
    this.recentlyLeft.delete(ip)
    this.options.callbacks.onDiscovered(ip, beacon.userId)
    this.peerPorts.set(ip, beacon.enetPort)
    const existing = this.sessions.get(ip)
    if (existing === undefined) {
      this.lastDialAt.set(ip, Date.now())
      this.createSession('client', ip, beacon.enetPort)?.start()
    } else if (existing.state !== 'ready') {
      // 通告说明对端在线，握手卡住时重新发起，不必等下一次刷新
      this.redial(ip)
    }
    if (beacon.type === 1) {
      this.replyAnnounce(rinfo)
    }
  }

  private createSession(
    role: 'client' | 'server',
    ip: string,
    port?: number
  ): PrivateSession | null {
    const remotePort = port ?? this.peerPorts.get(ip)
    if (remotePort === undefined) {
      this.reportError(new Error(`缺少对端 ${ip} 的 ENet 端口`))
      return null
    }
    let session: PrivateSession
    const callbacks: SessionCallbacks = {
      onText: (msgId, text, images, segments, payloadId, offline, receiptRequest) =>
        this.options.callbacks.onText(
          ip,
          msgId,
          text,
          images,
          segments,
          payloadId,
          offline,
          receiptRequest
        ),
      onUnsupported: (msgId) => this.options.callbacks.onUnsupported(ip, msgId),
      onTyping: (type) => this.options.callbacks.onTyping(ip, type),
      onOfflineSendCompleted: (type) => this.options.callbacks.onOfflineSendCompleted?.(ip, type),
      onOfflineDelete: (type) => this.options.callbacks.onOfflineDelete?.(ip, type),
      onRecall: (msgId, targetId) => this.options.callbacks.onRecall(ip, msgId, targetId),
      onAck: (msgId) => this.options.callbacks.onAck(ip, msgId),
      onReceipt: (msgId) => this.options.callbacks.onReceipt(ip, msgId),
      onReadReceipt: (text) => this.options.callbacks.onReadReceipt(ip, text),
      onProfile: (profile, filePort, reversePort, folderPort, folderReversePort) => {
        const merged = { ...profile, userId: this.peerUserIds.get(ip) ?? profile.userId }
        this.peerProfiles.set(ip, merged)
        if (filePort > 0) {
          this.peerFilePorts.set(ip, filePort)
        }
        if (reversePort > 0) {
          this.peerReversePorts.set(ip, reversePort)
        }
        if (folderPort > 0) {
          this.peerFolderPorts.set(ip, folderPort)
        }
        if (folderReversePort > 0) {
          this.peerFolderReversePorts.set(ip, folderReversePort)
        }
        this.options.callbacks.onProfile(
          ip,
          merged,
          filePort,
          reversePort,
          folderPort,
          folderReversePort
        )
      },
      onFileOffer: (offer) => this.options.callbacks.onFileOffer(ip, offer),
      onFileOperate: (cmd, taskId, op) => this.options.callbacks.onFileOperate(ip, cmd, taskId, op),
      onFileProgress: (taskId, totalSize, recvdSize) =>
        this.options.callbacks.onFileProgress(ip, taskId, totalSize, recvdSize),
      onFileReverse: (taskId) => this.options.callbacks.onFileReverse(ip, taskId),
      onFolderOffer: (offer) => this.options.callbacks.onFolderOffer(ip, offer),
      onFolderOperate: (cmd, taskId, op) =>
        this.options.callbacks.onFolderOperate(ip, cmd, taskId, op),
      onFolderReverse: (taskId) => this.options.callbacks.onFolderReverse(ip, taskId),
      onGroupInfo: (info) => this.options.callbacks.onGroupInfo(ip, info),
      onGroupUsers: (info, members) => this.options.callbacks.onGroupUsers(ip, info, members),
      onGroupMessage: (groupId, msgId, text, images, files, segments, payloadId) =>
        this.options.callbacks.onGroupMessage(
          ip,
          groupId,
          msgId,
          text,
          images,
          files,
          segments,
          payloadId
        ),
      onGroupRecall: (ip, groupId, msgId, targetId) =>
        this.options.callbacks.onGroupRecall(ip, groupId, msgId, targetId),
      onGroupReqInfo: (groupId) => this.options.callbacks.onGroupReqInfo(ip, groupId),
      onGroupInfoRsp: (ret, groupId, info) =>
        this.options.callbacks.onGroupInfoRsp(ip, ret, groupId, info),
      onGroupDismiss: (groupId) => this.options.callbacks.onGroupDismiss(ip, groupId),
      onGroupExit: (groupId) => this.options.callbacks.onGroupExit(ip, groupId),
      onGroupKick: (groupId) => this.options.callbacks.onGroupKick(ip, groupId),
      onShareDownload: (reqId, shareId) =>
        this.options.callbacks.onShareDownload(ip, reqId, shareId),
      onShareDownloadFolder: (reqId, shareId, channelId) =>
        this.options.callbacks.onShareDownloadFolder(ip, reqId, shareId, channelId),
      onShareDownloadFolderRsp: (reqId, err, channelId) =>
        this.options.callbacks.onShareDownloadFolderRsp(ip, reqId, err, channelId),
      onShareDownloadRsp: (reqId, err, fileId, fileSize, lastModify) =>
        this.options.callbacks.onShareDownloadRsp(ip, reqId, err, fileId, fileSize, lastModify),
      onRemindFile: (groupId, name, size, folder) =>
        this.options.callbacks.onRemindFile(ip, groupId, name, size, folder),
      onReady: (userId) => {
        const valid = isPrivateUserId(userId) ? userId : ''
        if (valid !== '') {
          this.peerUserIds.set(ip, valid)
        }
        this.options.callbacks.onReady(ip, valid)
      },
      onChangeInfo: (profile) => {
        const merged = { ...profile, userId: this.peerUserIds.get(ip) ?? profile.userId }
        this.peerProfiles.set(ip, merged)
        this.options.callbacks.onChangeInfo(ip, merged)
      },
      onStatus: (status) => this.options.callbacks.onStatus?.(ip, status),
      onSendFailed: (msgId) => this.options.callbacks.onSendFailed(ip, msgId),
      onState: (state) => this.handleState(ip, state, session),
      onLog: (message) => this.options.callbacks.onLog(message)
    }
    try {
      session = new PrivateSession({
        role,
        remoteIp: ip,
        remotePort,
        localIp: this.localIp,
        localPort: this.boundEnetPort,
        identity: this.options.identity,
        profile: this.profile,
        filePort: this.options.filePort,
        folderPort: this.options.folderPort,
        send: (data) => this.sendRaw(ip, remotePort, data),
        callbacks
      })
    } catch (error) {
      this.reportError(error instanceof Error ? error : new Error(String(error)))
      return null
    }
    this.sessions.set(ip, session)
    this.peerPorts.set(ip, remotePort)
    this.sessionCreatedAt.set(ip, Date.now())
    this.readySessions.delete(ip)
    return session
  }

  private handleState(ip: string, state: SessionState, session: PrivateSession | null): void {
    if (state === 'ready') {
      this.readySessions.add(ip)
      this.dialBackoff.delete(ip)
      this.recentlyLeft.delete(ip)
    }
    if (state === 'closed') {
      const current = this.sessions.get(ip)
      // 旧会话被新连接替换后关闭：新会话还在，不能报下线
      if (session !== null && current !== undefined && current !== session) return
      if (session !== null && current === session) {
        this.sessions.delete(ip)
        this.sessionCreatedAt.delete(ip)
        if (this.readySessions.delete(ip)) {
          // 曾经就绪的会话断开属于对端退出/网络问题，下次立即重拨
          this.dialBackoff.delete(ip)
        } else {
          const next = Math.min(
            (this.dialBackoff.get(ip) ?? REDIAL_INTERVAL_MS) * 2,
            MAX_REDIAL_BACKOFF_MS
          )
          this.dialBackoff.set(ip, next)
          this.log(`私有会话 ${ip} 握手未完成，下一次重拨间隔 ${next} 毫秒`)
        }
        if (session.closedByPeer && session.wasReady) {
          this.recentlyLeft.set(ip, Date.now())
          this.options.callbacks.onPeerLeft(ip)
        }
      }
    }
    this.options.callbacks.onState(ip, state, this.peerProfiles.get(ip) ?? null)
  }

  private sendRaw(ip: string, port: number, data: Buffer): void {
    const socket = this.enet
    if (socket === null) {
      this.log(`私有通道已停止，丢弃发往 ${ip}:${port} 的 ${data.length} 字节数据报`)
      return
    }
    socket.send(data, port, ip, (error) => {
      if (error !== null) this.reportError(error)
    })
  }

  private reportError(error: Error): void {
    this.log(`私有通道 socket 错误: ${describeError(error)}`)
    this.options.callbacks.onError(error)
  }

  private log(message: string): void {
    this.options.callbacks.onLog(message)
  }
}
