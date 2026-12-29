import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes, createHash } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import {
  app,
  clipboard,
  ClipboardItem,
  dialog,
  nativeImage,
  shell,
  BrowserWindow,
  type OpenDialogOptions,
  type SaveDialogOptions
} from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AppEvent,
  AppSnapshot,
  ConversationInfo,
  FavoriteSticker,
  FileTaskInfo,
  GroupInfo,
  GroupMemberInfo,
  MessageInfo,
  MessagesPage,
  MessagesSearchResult,
  PeerInfo,
  SendTextResult,
  StagedAttachment
} from '../shared/domain'
import type {
  AppInfo,
  BatchSendResult,
  MessagesAroundRequest,
  MessagesListRequest,
  MessagesSearchRequest,
  MessagesSendRequest,
  NwtImportPreview,
  NwtImportRequest,
  NwtImportSummary,
  PeerMergeResult,
  RichPart,
  StagePathsResult
} from '../shared/ipc'
import { IPC } from '../shared/ipc'
import type { RpcSettings, Settings } from '../shared/settings'
import type { GatewayStatus } from '../shared/ipc'
import { cardPayloadJson, createPayloadId, messagePayloadJson } from './protocol/private/messages'
import type {
  PrivateFileOffer,
  PrivateImageRef,
  ReadReceiptKind
} from './protocol/private/messages'
import type {
  PrivateCardNode,
  PrivateContentSegment,
  PrivateGroupFileRef,
  PrivateGroupInfo,
  PrivateGroupMember,
  PrivateProfile,
  RemoteProfile
} from './protocol/private/messages'
import {
  nextPrivateSeq,
  outstandingToFail,
  receiptRequestOf,
  receiptsToSend
} from './protocol/private/route'
import { PrivateService } from './protocol/private/service'
import type { SessionState } from './protocol/private/session'
import { fileTimeFromMs } from './protocol/private/messages'
import { matchImageReverse } from './files/image-reverse'
import { PeerRegistry, normalizePeerStatus } from './peers/registry'
import { applyPresence } from './peers/presence'
import { chooseMacKeepPeer } from './peers/dedupe'
import { lookupMac, lookupMacTable } from './peers/neighbor'
import { reconcileDirectConversations } from './store/peer-conversations'
import { PrivateFolderTransfer, type OutgoingFolder } from './files/folder-transfer'
import { scanFolder } from './files/folder-info'
import { PrivateFileTransfer, type PrivateTransferConnection } from './files/private-transfer'
import { StagedStore, type StagedFile, type StagedSource } from './files/staged'
import { sanitizeFileName, uniqueName } from './files/names'
import { monotonicProgress } from './files/progress'
import { receiveFolder } from './files/layout'
import {
  applyGroupFileMemberResult,
  groupFileMemberResults,
  initialGroupFileMemberResults,
  resolveGroupFileMember,
  type GroupFileMemberCandidate,
  type GroupFileMemberUpdate
} from '../shared/group-file'
import { NotificationManager } from './notify/manager'
import {
  createRepositories,
  directConversationId,
  groupConversationId,
  type QGroupInfo,
  type Repositories
} from './store/repositories'
import { importLegacyHistory } from './store/import'
import { renamePeerKey } from './store/peer-keys'
import { mergePeers as mergePeerRecords } from './store/peer-merge'
import { applyNwtImport, readNwtData, type NwtData } from './store/nwt-import'
import { applyNwtHistory, readNwtHistory, type NwtHistory } from './store/nwt-history'
import type { SettingsStore } from './settings/store'
import { createPrivateId, privateUserId } from './identity'
import { AppServiceBridge } from './gateway-bridge'
import type { GatewayBridge, GatewayBridgeEvent, GatewaySendResult } from './gateway/bridge'
import { GatewayServer } from './gateway'
import { createRpcToken } from './gateway/auth'
import { decideGatewayRestart, gatewayPending as computeGatewayPending } from './gateway/lifecycle'
import { isPrivateUserId } from '../shared/private-id'
import {
  isPresenceStatus,
  resolveIdlePresence,
  type AutoPresence,
  type PresenceStatus
} from './presence'
import { groupInfoNotices } from './groups/info-notice'
import {
  memberChangeNotices,
  memberExitNotice,
  memberJoinNotice,
  memberKickNotice
} from './groups/member-notice'
import { FavoriteStore } from './emotion/favorites'
import { PrivateIncomingInbox, type PrivateIncomingInput } from './messages/private-inbox'
import { AvatarStore } from './avatar/store'
import { findUtf16Md5 } from './avatar/scan'
import { logStartup } from './startup-log'
import { debugLog, errorLog } from './debug-log'

function privateProfile(settings: Settings): PrivateProfile {
  return {
    name: settings.identity.displayName,
    group: settings.identity.group,
    corporation: settings.identity.corporation,
    department: settings.identity.department,
    sign: settings.identity.sign,
    status: settings.identity.status,
    avatarId: settings.identity.avatarId,
    avatarMd5: settings.identity.avatarMd5
  }
}

// 私有通道种子地址写成 IP 或 IP:端口，端口留空时由服务用默认 ENet 端口
function parsePrivateSeed(value: string): { ip: string; port?: number } | null {
  const trimmed = value.trim()
  if (trimmed === '') {
    return null
  }
  const colon = trimmed.lastIndexOf(':')
  const ip = colon >= 0 ? trimmed.slice(0, colon) : trimmed
  if (!isIPv4(ip)) {
    return null
  }
  if (colon < 0) {
    return { ip }
  }
  const port = Number(trimmed.slice(colon + 1))
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? { ip, port } : null
}

function privateSeeds(settings: Settings): Array<{ ip: string; port?: number }> {
  const seeds: Array<{ ip: string; port?: number }> = []
  for (const value of settings.network.privateSeeds) {
    const seed = parsePrivateSeed(value)
    if (seed === null) {
      if (value.trim() !== '') {
        logStartup(`忽略无法解析的私有通道种子地址: ${value}`)
      }
      continue
    }
    seeds.push(seed)
  }
  return seeds
}

// 交给私有通道后等 1005/1006 的期限；超时按发送失败处理，由用户重试
const PRIVATE_SEND_TIMEOUT_MS = 30_000
const PRIVATE_SEND_SWEEP_MS = 1000
// 内网通与微信一样，超过两分钟不能撤回
const RECALL_WINDOW_MS = 2 * 60 * 1000
// 对端在线后等 2 秒再发图片卡片，避开刚上线就断开的抖动；离线队列补发不等待
const IMAGE_CARD_DEBOUNCE_MS = 2_000
// 手动刷新联系人的同步窗口：这段时间内靠通告与探活回包判定谁真正在线
const PRESENCE_SYNC_MS = 8_000
const execFileAsync = promisify(execFile)

function payloadIdOf(meta: string): string {
  try {
    const parsed = JSON.parse(meta) as Record<string, unknown>
    return typeof parsed.nwtPayloadId === 'string' ? parsed.nwtPayloadId : ''
  } catch {
    return ''
  }
}

// 传给真实客户端的接收进度文字：速度与剩余时间由本机统计
function transferSpeedText(received: number, total: number, elapsedMs: number): string {
  if (received <= 0 || elapsedMs <= 0) return '未知速度，剩余时间: 未知'
  const seconds = elapsedMs / 1000
  const bytesPerSecond = received / seconds
  const speed =
    bytesPerSecond >= 1024 * 1024
      ? `${(bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s`
      : `${Math.max(1, Math.round(bytesPerSecond / 1024))} KB/s`
  if (total <= 0) return speed
  const remaining = Math.max(0, total - received) / bytesPerSecond
  return `${speed}，剩余时间: ${Math.ceil(remaining)} 秒`
}

const IMAGE_PATH = /\.(png|jpe?g|gif|bmp|webp|avif|tiff?)$/i

function imageExtension(mime: string): string {
  switch (mime) {
    case 'image/jpeg':
      return 'jpg'
    case 'image/gif':
      return 'gif'
    case 'image/bmp':
      return 'bmp'
    case 'image/webp':
      return 'webp'
    default:
      return 'png'
  }
}

// 复制到剪贴板时要按扩展名给出 MIME，Electron 44 的 clipboard 只认 Blob 的 MIME
function imageMimeOf(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.bmp')) return 'image/bmp'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.png')) return 'image/png'
  return ''
}

function isImagePath(path: string): boolean {
  return IMAGE_PATH.test(path)
}

// 收到图片先按编号存成 .png，这里按文件头还原真实格式，GIF 才能保持动画
function imageExtensionFromMagic(header: Buffer): string {
  if (header.length >= 6) {
    const signature = header.toString('ascii', 0, 6)
    if (signature === 'GIF87a' || signature === 'GIF89a') return 'gif'
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8) return 'jpg'
  if (
    header.length >= 12 &&
    header.toString('ascii', 0, 4) === 'RIFF' &&
    header.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp'
  }
  if (header.length >= 2 && header.toString('ascii', 0, 2) === 'BM') return 'bmp'
  return ''
}

// 图片卡片里的 md5 用于对端判断缓存命中；只对图片计算，且限制大小
function fileMd5(path: string): string {
  const stats = statSync(path)
  if (stats.size > 32 * 1024 * 1024) {
    return ''
  }
  return createHash('md5').update(readFileSync(path)).digest('hex')
}

function localIpv4(): string {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return '127.0.0.1'
}

interface OutstandingPrivateSend {
  ip: string
  conversationId: string
  msgId: number
  sentAt: number
}

interface PrivateIncomingFile {
  taskId: string
  fileId: number
  ip: string
  fileTaskId: string
  name: string
  size: number
  saveDir: string
  savePath: string
  peerUserId: string
  // 用户（或自动接收）已经同意；对端宣布开始（1010）后才真正去连
  accepted: boolean
  startSignaled: boolean
  started: boolean
}

interface OutgoingGroupFile {
  fileId: number
  shareId: string
  groupId: string
  messageId: number
  name: string
  size: number
  targets: GroupFileMemberCandidate[]
}

export class AppService {
  private readonly repos: Repositories
  private readonly favorites: FavoriteStore
  private readonly avatars: AvatarStore
  // 正在取或已经取过的头像 md5，避免同一个头像重复连对端
  private readonly avatarFetches = new Set<string>()
  private readonly registry: PeerRegistry
  private readonly notifications: NotificationManager
  private readonly receiveDir: string
  private window: BrowserWindow | null = null
  private started = false
  private autoPresence: AutoPresence | null = null
  private lastStatus = 0
  private lastPrivateProfile: PrivateProfile | null = null
  private privateService: PrivateService | null = null
  // Agent 网关的业务桥接；只有网关启用时才创建
  private gatewayBridgeInstance: AppServiceBridge | null = null
  private readonly gatewayListeners = new Set<(event: GatewayBridgeEvent) => void>()
  private gateway: GatewayServer | null = null
  private gatewayError = ''
  private gatewayTask: Promise<void> = Promise.resolve()
  private lastRpc: RpcSettings | null = null
  // 最近一次真正应用到网关的 RPC 配置；与设置不一致时只提示重载，不自动重启
  private appliedRpc: RpcSettings | null = null
  // 最近一次收到 9011 发现通告的时间，按远端地址记录
  private readonly discoveredAt = new Map<string, number>()
  // 读取网卡地址的节流时间，按地址记录
  private readonly macLookupAt = new Map<string, number>()
  private macSyncTimer: ReturnType<typeof setTimeout> | null = null
  private readonly debugFileStates = new Map<string, string>()
  private peersFlushTimer: ReturnType<typeof setTimeout> | null = null
  private pendingPeers: PeerInfo[] | null = null
  private lastPeersDebugAt = 0
  private discoveryTtlMs = 90_000
  private presenceTimer: ReturnType<typeof setInterval> | null = null
  // 手动刷新的在线状态同步窗口
  private presenceSyncTimer: ReturnType<typeof setTimeout> | null = null
  private privateFiles: PrivateFileTransfer | null = null
  private readonly privateFileTasks = new Map<
    number,
    { fileTaskId: string; direction: 'in' | 'out'; taskId: string; ip: string }
  >()
  private readonly privateIncomingFiles = new Map<string, PrivateIncomingFile>()
  // 图片消息里的文件号 → 消息 id，图片收到后挂到这条消息上
  private readonly privateImageMessages = new Map<number, number>()
  // 只发了卡片的图片：等对端发 1019 来要，再用窗口通道推过去
  // 图片卡片：文件号 → 还没来要这张图的对端（群发时会有多个）
  private readonly privateImagePushes = new Map<number, Array<{ ip: string; taskId: string }>>()
  // 等在线防抖后再发卡片的图片消息：消息 id → 对端 ip
  private readonly pendingImageCards = new Map<number, string>()
  // 对端最近一次握手就绪的时间，用于上线后的 2 秒防抖
  private readonly imageCardReadyAt = new Map<string, number>()
  // 按对端合并的图片卡片发送定时器
  private readonly imageCardTimers = new Map<string, ReturnType<typeof setTimeout>>()
  // 文件夹通道的研究探针：只记录收到的帧结构
  private privateFolders: PrivateFolderTransfer | null = null
  private readonly folderOutgoing = new Map<string, OutgoingFolder>()
  // 文件夹任务 → 聊天消息，用于把收发状态写回气泡
  private readonly folderLinks = new Map<string, { conversationId: string; messageId: number }>()
  // 自动接收关闭时，等待用户确认的文件夹邀请
  private readonly privateFolderOffers = new Map<
    string,
    {
      ip: string
      name: string
      size: number
      saveDir: string
      conversationId: string
      messageId: number
    }
  >()
  // 群文件：本机作为发送方时按 share id 记住要提供哪个文件或文件夹
  private readonly groupShares = new Map<
    string,
    { fileId: number; size: number; modified: number; folder?: OutgoingFolder }
  >()
  // 群文件：本机作为发送方时按文件号记住消息与目标成员，发送回调按连接识别成员
  private readonly groupFileTransfers = new Map<number, OutgoingGroupFile>()
  private readonly groupFileProgressAt = new Map<string, number>()
  // 群文件夹：本机作为接收方时按 CHANNEL_ID 记住这一路下载
  private readonly groupFolderDownloads = new Map<
    string,
    {
      ip: string
      groupId: string
      conversationId: string
      messageId: number
      name: string
      saveDir: string
      sourcePath: string
      size: number
    }
  >()
  // 群文件夹：本机作为发送方时按 share id 统计各成员的推送结果
  private readonly groupFolderStates = new Map<
    string,
    { messageId: number; total: number; ok: number; failed: number }
  >()
  // 群文件：本机作为接收方时按 REQ_ID 记住正在要哪个文件
  private readonly groupDownloads = new Map<
    number,
    {
      ip: string
      groupId: string
      conversationId: string
      messageId: number
      fileTaskId: string
      name: string
      size: number
      savePath: string
      saveDir: string
      text: string
      // 发送方给的原始路径，回执里要原样带回
      sourcePath: string
    }
  >()
  private groupRequestSeq = 0
  // 已发出群资料请求的群，收到应答前不动本地数据
  private readonly groupInfoProbes = new Set<string>()
  // 收到的图片：文件号 → 卡片里的 md5，用来写图片缓存
  private readonly privateImageMd5 = new Map<number, string>()
  private readonly privateTaskIds = new Map<string, number>()
  // 已经因 1019 反向请求开始推数据的文件，避免重复连接
  private readonly privateReverseStarted = new Set<string>()
  private pendingNwt: { source: string; data: NwtData; history: NwtHistory } | null = null
  // 每个会话最近一次发「正在输入」的时间，避免每次按键都发
  private readonly typingSentAt = new Map<string, number>()
  // 文件进度上报节流：文件号 → 上次落库时间
  private readonly progressReportedAt = new Map<number, number>()
  private readonly progressStartedAt = new Map<number, number>()
  private readonly remoteProgressAt = new Map<number, number>()
  private readonly folderProgressAt = new Map<string, number>()
  private privateSeq = 0
  // 已经发过已读回执的消息 id，避免每次 markRead 重复发送
  private readonly privateReceipts = new Set<number>()
  // 交给私有通道、还在等 1005/1006 的消息，键是私有消息号
  private readonly privateOutstanding = new Map<number, OutstandingPrivateSend>()
  private readonly privateInbox: PrivateIncomingInbox
  private privateSweep: ReturnType<typeof setInterval> | null = null
  private fileSeq = 0
  private readonly fileLinks = new Map<string, { conversationId: string; messageId: number }>()
  // 待发区：粘贴的图片和选中的文件都在这里等发送
  private readonly staged = new StagedStore()

  constructor(
    private readonly db: DatabaseSync,
    private readonly settings: SettingsStore,
    private readonly appInfo: AppInfo
  ) {
    this.repos = createRepositories(db)
    this.favorites = new FavoriteStore(join(app.getPath('userData'), 'emotion-favorites'))
    this.avatars = new AvatarStore(join(app.getPath('userData'), 'avatars'))
    let receiveDir = settings.get().files.receiveDir
    if (receiveDir === '') {
      const downloads = join(app.getPath('downloads'), this.appInfo.name)
      try {
        mkdirSync(downloads, { recursive: true })
        receiveDir = downloads
      } catch {
        receiveDir = join(app.getPath('userData'), 'recv')
        logStartup(`下载目录不可写，接收目录改为 ${receiveDir}`)
      }
    }
    this.receiveDir = receiveDir
    this.registry = new PeerRegistry(this.repos.peers.list(), {
      onPeers: (peers) => this.handlePeers(peers),
      onPeerKeyChanged: (from, to) => this.handlePeerKeyChanged(from, to)
    })
    this.notifications = new NotificationManager(settings, () => this.window)
    this.privateInbox = new PrivateIncomingInbox(db, (input, message) =>
      this.afterPrivateIncoming(input, message)
    )
  }

  attachWindow(window: BrowserWindow | null): void {
    this.window = window
  }

  async start(): Promise<void> {
    this.importLegacyHistory()
    this.ensurePrivateId()
    this.started = true
    this.reconcileConversations()
    await this.startPrivateService()
    this.handlePeers(this.registry.getPeers())
    this.autoMergeStoredMacs()
    this.syncPeerMacs()
    this.scheduleMacSync(5000)
    this.startPresenceSweep()
    this.notifications.setUnread(this.unreadTotal())
    if (this.settings.get().network.rpc.enabled) {
      await this.startGateway()
    }
    this.lastRpc = this.settings.get().network.rpc
    this.appliedRpc = this.settings.get().network.rpc
  }

  // 私有通道的用户标识首次运行时生成并写进设置，之后一直沿用；
  // 数据目录只读时写不进去不影响本次运行，privateUserId 会按账号与主机名派生
  private ensurePrivateId(): void {
    if (this.settings.get().identity.privateId !== '') {
      return
    }
    try {
      this.settings.update({ identity: { privateId: createPrivateId() } })
    } catch (error) {
      logStartup('private id save failed: ' + (error as Error).message)
    }
  }

  private async startPrivateService(): Promise<void> {
    try {
      const settings = this.settings.get()
      const userId = privateUserId(settings)
      const profile = privateProfile(settings)
      this.discoveryTtlMs = Math.max(settings.network.broadcastInterval * 3000, 90_000)
      const filePort = settings.network.privateFilePort
      const transfer = new PrivateFileTransfer({
        bindAddr: settings.network.bindAddr,
        port: filePort,
        localUserId: userId,
        localIp: localIpv4(),
        localName: profile.name,
        resolveAvatar: (fileId) => {
          const identity = this.settings.get().identity
          if (identity.avatarMd5 === '' || identity.avatarId !== fileId) return null
          const path = this.avatars.path(identity.avatarMd5)
          if (!existsSync(path)) return null
          return { path, size: statSync(path).size }
        },
        resolveGroupPhoto: (body) => this.findGroupPhoto(body),
        callbacks: {
          onProgress: (fileId, received, connection) =>
            this.handlePrivateFileProgress(fileId, received, connection),
          onDone: (fileId, path, connection) =>
            this.handlePrivateFileDone(fileId, path, connection),
          onError: (fileId, error, connection) =>
            this.handlePrivateFileError(fileId, error, connection)
        },
        onLog: (message) => logStartup('private files: ' + message)
      })
      await transfer.start()
      this.privateFiles = transfer
      const folderPort = await this.startPrivateFolders(
        settings.network.privateFolderPort,
        settings.network.bindAddr
      )
      const service = new PrivateService({
        identity: { userId, peerId: randomBytes(16) },
        profile,
        bindAddr: settings.network.bindAddr,
        beaconPort: settings.network.privatePort,
        enetPort: settings.network.privateEnetPort,
        filePort,
        folderPort,
        broadcastIntervalMs: settings.network.broadcastInterval * 1000,
        seeds: privateSeeds(settings),
        callbacks: {
          onText: (ip, msgId, text, images, segments, payloadId, offline, receiptRequest) =>
            this.handlePrivateText(
              ip,
              msgId,
              text,
              images,
              segments,
              payloadId,
              offline,
              receiptRequest
            ),
          onUnsupported: (ip, msgId) => logStartup(`私有通道收到暂不支持的消息 ${msgId}（${ip}）`),
          onTyping: (ip, type) => this.handlePrivateTyping(ip, type),
          onOfflineSendCompleted: (ip, type) =>
            logStartup(`私有离线队列发送完成 ip=${ip} TYPE=${type}，已回复 1023 删除确认`),
          onOfflineDelete: (ip, type) =>
            logStartup(
              `收到私有离线队列删除确认 ip=${ip} TYPE=${type}；当前没有待删除的离线发送队列`
            ),
          onRecall: (ip, msgId, targetId) => this.handlePrivateRecall(ip, msgId, targetId),
          onAck: (ip, msgId) => {
            this.privateOutstanding.delete(msgId)
            this.handlePrivateStatus(ip, msgId, 'delivered')
          },
          onReceipt: (ip, msgId) => {
            this.privateOutstanding.delete(msgId)
            this.handlePrivateStatus(ip, msgId, 'read')
          },
          onReadReceipt: (ip, text) => this.handlePrivateReadReceipt(ip, text),
          onProfile: (ip, remote, filePort, _reversePort, folderPort, folderReversePort) => {
            this.upsertPrivatePeer(ip, remote)
            // 对端可能先探测“同号文件端口”再决定是否发图，握手后就把它的端口号也监听起来
            if (filePort > 0) {
              void this.privateFiles?.listenExtra(filePort)
            }
            if (folderPort > 0 || folderReversePort > 0) {
              logStartup(
                `私有会话 ${ip} 对端文件夹端口 ${folderPort}，反向端口 ${folderReversePort}`
              )
              // 对端反向连接时按它自己的端口号连过来，本机要把这个号也监听起来
              if (folderPort > 0) {
                void this.privateFolders?.listenExtra(folderPort)
              }
            }
          },
          onFolderOffer: (ip, offer) => this.handlePrivateFolderOffer(ip, offer),
          onFolderOperate: (ip, cmd, taskId, op) => {
            logStartup(`私有文件夹操作 ${ip} 命令 ${cmd} 任务 ${taskId} OP=${op}`)
            if (cmd === 1015) {
              if (op === 2) {
                this.startFolderSend(ip, taskId)
              } else {
                // 对端接收方发来取消：停止本端发送，不再等回执
                this.cancelFolder(taskId, { notifyPeer: false, peerStopped: true })
              }
              return
            }
            if (cmd === 1014 && op !== 2) {
              // 对端发送方取消了这次文件夹任务；还没接受就视为撤回，去掉气泡
              const link = this.folderLinks.get(taskId)
              const message =
                link === undefined ? null : this.repos.messages.getMessage(link.messageId)
              let pending = false
              if (message !== null) {
                try {
                  pending = (JSON.parse(message.meta) as { pending?: unknown }).pending === true
                } catch {
                  pending = false
                }
              }
              this.cancelFolder(taskId, {
                notifyPeer: false,
                peerStopped: !pending,
                remove: pending
              })
            }
          },
          onFolderReverse: (ip, taskId) => this.handlePrivateFolderReverse(ip, taskId),
          onGroupInfo: (ip, info) => this.handleGroupInfo(ip, info),
          onGroupUsers: (ip, info, members) => this.handleGroupUsers(ip, info, members),
          onGroupMessage: (ip, groupId, msgId, text, images, files, segments, payloadId) =>
            this.handleGroupMessage(ip, groupId, msgId, text, images, files, segments, payloadId),
          onGroupRecall: (ip, groupId, msgId, targetId) =>
            this.handleGroupRecall(ip, groupId, msgId, targetId),
          onShareDownload: (ip, reqId, shareId) =>
            this.handleGroupShareDownload(ip, reqId, shareId),
          onShareDownloadFolder: (ip, reqId, shareId, channelId) =>
            this.handleGroupFolderDownload(ip, reqId, shareId, channelId),
          onShareDownloadFolderRsp: (ip, reqId, err, channelId) =>
            this.handleGroupFolderResponse(ip, reqId, err, channelId),
          onShareDownloadRsp: (ip, reqId, err, fileId, fileSize, lastModify) =>
            this.handleGroupShareResponse(ip, reqId, err, fileId, fileSize, lastModify),
          onRemindFile: (ip, groupId, name, size, folder) =>
            this.handleGroupFileRemind(ip, groupId, name, size, folder),
          onGroupReqInfo: (ip, groupId) => this.handleGroupReqInfo(ip, groupId),
          onGroupInfoRsp: (ip, ret, groupId, info) =>
            this.handleGroupInfoRsp(ip, ret, groupId, info),
          onGroupDismiss: (ip, groupId) => this.handleGroupRemoved(ip, groupId, '解散'),
          onGroupKick: (ip, groupId) => this.handleGroupRemoved(ip, groupId, '被移出'),
          onGroupExit: (ip, groupId) => this.handleGroupMemberExit(ip, groupId),
          onReady: (ip, userId) => this.handlePrivateReady(ip, userId),
          onChangeInfo: (ip, profile) => this.upsertPrivatePeer(ip, profile),
          onStatus: (ip, status) => this.handlePrivateStatusChange(ip, status),
          onFileOffer: (ip, offer) => this.handlePrivateFileOffer(ip, offer),
          onFileOperate: (ip, cmd, taskId, op) =>
            this.handlePrivateFileOperate(ip, cmd, taskId, op),
          onFileProgress: (ip, taskId, totalSize, recvdSize) =>
            this.handlePrivateFileRemoteProgress(ip, taskId, totalSize, recvdSize),
          onFileReverse: (ip, taskId) => this.handlePrivateFileReverse(ip, taskId),
          onSendFailed: (ip, msgId) => this.handlePrivateSendFailed(ip, msgId),
          onState: (ip, state, remote) => this.handlePrivateState(ip, state, remote),
          onPeerLeft: (ip) => this.handlePrivatePeerLeft(ip),
          onDiscovered: (ip, userId) => this.handlePrivateDiscovered(ip, userId),
          onActivity: (ip) => this.registry.touchPrivatePeer(ip),
          onLog: (message) => logStartup('private: ' + message),
          onError: (error) => {
            logStartup('private error: ' + error.message)
            errorLog('protocol', '私有通道错误', error)
          }
        }
      })
      // 先挂上引用再启动：启动过程中就可能完成握手，联系人事件要能查到会话状态
      this.privateService = service
      try {
        await service.start()
      } catch (error) {
        this.privateService = null
        throw error
      }
    } catch (error) {
      logStartup('private service start failed: ' + (error as Error).message)
      errorLog('protocol', '私有通道启动失败', error)
    }
  }

  // 文件夹通道失败只影响文件夹，私有文字与文件照旧
  private async startPrivateFolders(port: number, bindAddr: string): Promise<number> {
    if (port <= 0) {
      logStartup('私有文件夹通道未启用（端口为 0）')
      return 0
    }
    const transfer = new PrivateFolderTransfer({
      bindAddr,
      port,
      callbacks: {
        onProgress: (taskId, received, total) => {
          const group = this.groupFolderDownloads.get(taskId)
          if (group !== undefined) group.size = total
          this.updateFolderProgress(taskId, received, total)
        },
        onDone: (taskId, dir) => {
          logStartup(`私有文件夹接收完成 任务=${taskId} 目录=${dir}`)
          this.handleFolderDone(taskId, dir)
        },
        onError: (taskId, error) => {
          logStartup(`私有文件夹接收失败 任务=${taskId}：${error.message}`)
          errorLog('folder', '文件夹接收失败', { taskId, error })
          this.handleFolderError(taskId)
        }
      },
      onLog: (message) => logStartup('private folders: ' + message)
    })
    try {
      await transfer.start()
      this.privateFolders = transfer
      return port
    } catch (error) {
      logStartup('私有文件夹通道监听失败: ' + (error as Error).message)
      return 0
    }
  }

  // 对端发来文件夹邀请：按自动接收设置决定立即接收或等用户确认
  private handlePrivateFolderOffer(
    ip: string,
    offer: { taskId: string; name: string; size: number; maxItemPath: number; maxItemSize: number }
  ): void {
    logStartup(
      `私有文件夹邀请 ${ip} 任务=${offer.taskId} 名称=${offer.name} 大小=${offer.size} ` +
        `最长路径=${offer.maxItemPath} 最大文件=${offer.maxItemSize}`
    )
    const service = this.privateService
    const transfer = this.privateFolders
    if (service === null || transfer === null) return
    const peerKey = this.registry.peerKeyForIp(ip)
    const peer = peerKey === null ? null : this.repos.peers.get(peerKey)
    const name = sanitizeFileName(basename(offer.name)) || '收到的文件夹'
    const saveDir = join(this.receiveDirFor(peerKey ?? ip, peer?.name ?? ip), name)
    const autoAccept = this.settings.get().files.autoAccept
    // 没有联系人时没有界面可以确认，直接按自动接收处理
    const waitForUser = !autoAccept && peerKey !== null

    if (waitForUser) {
      mkdirSync(saveDir, { recursive: true })
      const conversation = this.repos.conversations.ensureDirect(
        peerKey,
        peer?.alias || peer?.name || ip
      )
      const message = this.repos.messages.insertIncoming(
        conversation.id,
        name,
        this.nextPrivateMessageId(),
        'folder',
        JSON.stringify({
          source: 'private-folder',
          taskId: offer.taskId,
          size: offer.size,
          dir: saveDir,
          incoming: true,
          pending: true
        })
      )
      this.folderLinks.set(offer.taskId, {
        conversationId: conversation.id,
        messageId: message.id
      })
      this.privateFolderOffers.set(offer.taskId, {
        ip,
        name,
        size: offer.size,
        saveDir,
        conversationId: conversation.id,
        messageId: message.id
      })
      this.repos.conversations.touch(conversation.id, message.createdAt, 1)
      this.emit({ type: 'message', message })
      this.emitConversation(conversation.id)
      logStartup(`私有文件夹邀请 ${offer.taskId} 等待用户确认（自动接收已关闭）`)
      return
    }

    this.acceptIncomingFolder(offer.taskId, {
      ip,
      name,
      size: offer.size,
      saveDir,
      peerKey: peerKey ?? '',
      peerName: peer?.alias || peer?.name || ip
    })
  }

  // 真正接收文件夹：建目录、登记任务并回 1015 OP=2
  private acceptIncomingFolder(
    taskId: string,
    input: {
      ip: string
      name: string
      size: number
      saveDir: string
      peerKey: string
      peerName: string
    }
  ): void {
    const service = this.privateService
    const transfer = this.privateFolders
    if (service === null || transfer === null) return
    mkdirSync(input.saveDir, { recursive: true })
    transfer.registerIncoming({
      taskId,
      name: input.name,
      saveDir: input.saveDir,
      size: input.size
    })
    service.sendOperateRecvFolder(input.ip, taskId, 2)
    if (input.peerKey !== '') {
      const existing = this.folderLinks.get(taskId)
      if (existing !== undefined) {
        this.patchFolderMessage(taskId, { pending: false, phase: 'receiving' })
      } else {
        const conversation = this.repos.conversations.ensureDirect(input.peerKey, input.peerName)
        const message = this.repos.messages.insertIncoming(
          conversation.id,
          input.name,
          this.nextPrivateMessageId(),
          'folder',
          JSON.stringify({
            source: 'private-folder',
            taskId,
            size: input.size,
            dir: input.saveDir,
            incoming: true,
            phase: 'receiving'
          })
        )
        this.folderLinks.set(taskId, {
          conversationId: conversation.id,
          messageId: message.id
        })
        this.repos.conversations.touch(conversation.id, message.createdAt, 1)
        this.emit({ type: 'message', message })
        this.emitConversation(conversation.id)
      }
    }
    logStartup(`私有文件夹邀请：已回 1015 OP=2（任务 ${taskId}），保存到 ${input.saveDir}`)
  }

  // 自动接收关闭时，用户点“接收”
  acceptFolder(taskId: string): void {
    const offer = this.privateFolderOffers.get(taskId)
    if (offer === undefined) throw new Error('文件夹邀请不存在')
    this.privateFolderOffers.delete(taskId)
    this.acceptIncomingFolder(taskId, {
      ...offer,
      peerKey: this.folderPeerKey(offer.conversationId),
      peerName: ''
    })
  }

  // 自动接收关闭时，用户点“拒绝”；协议拒收 OP 未还原，用发送端取消的 OP=1 通知对端
  rejectFolder(taskId: string): void {
    const offer = this.privateFolderOffers.get(taskId)
    if (offer === undefined) throw new Error('文件夹邀请不存在')
    this.privateService?.sendOperateRecvFolder(offer.ip, taskId, 1)
    this.privateFolderOffers.delete(taskId)
    this.folderLinks.delete(taskId)
    this.patchFolderMessage(taskId, { pending: false, rejected: true }, 'failed', offer)
    logStartup(`私有文件夹邀请 ${taskId} 已拒绝，并通知对端取消`)
  }

  // 停止文件夹发送或接收；对端是真实客户端时也发取消操作，避免它一直等待
  cancelFolder(
    taskId: string,
    options: { notifyPeer?: boolean; peerStopped?: boolean; remove?: boolean } = {}
  ): void {
    const offer = this.privateFolderOffers.get(taskId)
    const link = this.folderLinks.get(taskId)
    const message = link === undefined ? null : this.repos.messages.getMessage(link.messageId)
    const direction = message?.direction === 'out' ? 'out' : 'in'
    if (options.notifyPeer !== false) {
      const ip = offer?.ip ?? this.folderPeerIp(taskId)
      if (ip !== '') {
        if (direction === 'out') {
          this.privateService?.sendOperateSendFolder(ip, taskId, 1)
        } else {
          this.privateService?.sendOperateRecvFolder(ip, taskId, 1)
        }
      }
    }
    this.privateFolderOffers.delete(taskId)
    this.folderOutgoing.delete(taskId)
    this.privateFolders?.cancel(taskId)
    this.folderLinks.delete(taskId)
    if (link === undefined || message === null) return
    if (options.remove === true) {
      // 对方还没接收就撤回：气泡直接消失，不留“已停止”记录
      this.dropMessage(link.conversationId, message.id)
      logStartup(`文件夹任务 ${taskId} 已撤回`)
      return
    }
    let meta: Record<string, unknown>
    try {
      meta = JSON.parse(message.meta) as Record<string, unknown>
    } catch {
      meta = {}
    }
    if (meta.done === true || meta.canceled === true || meta.rejected === true) return
    const nextMeta = JSON.stringify({
      ...meta,
      canceled: true,
      pending: false,
      peerStopped: options.peerStopped === true,
      phase: 'canceled'
    })
    this.repos.messages.setMeta(message.id, nextMeta)
    if (message.direction === 'out') this.repos.messages.setStatus(message.id, 'canceled')
    this.emit({
      type: 'message',
      message: {
        ...message,
        meta: nextMeta,
        status: message.direction === 'out' ? 'canceled' : message.status
      }
    })
    logStartup(`文件夹任务 ${taskId} 已停止`)
  }

  private folderPeerIp(taskId: string): string {
    const link = this.folderLinks.get(taskId)
    if (link === undefined) return ''
    const conversation = this.repos.conversations.get(link.conversationId)
    const peerKey = conversation?.peerKey
    if (peerKey === null || peerKey === undefined || peerKey === '') return ''
    return this.repos.peers.get(peerKey)?.ip ?? ''
  }

  private folderPeerKey(conversationId: string): string {
    return this.repos.conversations.get(conversationId)?.peerKey ?? ''
  }

  private patchFolderMessage(
    taskId: string,
    patch: Record<string, unknown>,
    status?: string,
    linkOverride?: { conversationId: string; messageId: number }
  ): void {
    const link = linkOverride ?? this.folderLinks.get(taskId)
    if (link === undefined) return
    const message = this.repos.messages.getMessage(link.messageId)
    if (message === null) return
    let meta: Record<string, unknown>
    try {
      meta = JSON.parse(message.meta) as Record<string, unknown>
    } catch {
      meta = {}
    }
    const nextMeta = JSON.stringify({ ...meta, ...patch })
    this.repos.messages.setMeta(message.id, nextMeta)
    if (status !== undefined) this.repos.messages.setStatus(message.id, status)
    this.emit({
      type: 'message',
      message: { ...message, meta: nextMeta, status: status ?? message.status }
    })
  }

  // 对端接受文件夹后，连接它的文件夹端口开始推送
  private startFolderSend(ip: string, taskId: string): void {
    const folder = this.folderOutgoing.get(taskId)
    const transfer = this.privateFolders
    const service = this.privateService
    if (folder === undefined || transfer === null || service === null) {
      return
    }
    this.folderOutgoing.delete(taskId)
    this.patchFolderMessage(taskId, { phase: 'sending' }, 'sending')
    const advertised = service.peerFolderPort(ip)
    const port = advertised > 0 ? advertised : 9014
    logStartup(`私有文件夹发送：对端已接受，连接 ${ip}:${port}（任务 ${taskId}）`)
    void transfer
      .send(ip, folder, port)
      .then(() => this.handleFolderDone(taskId, folder.root))
      .catch(async (error: unknown) => {
        // 对端公布的口径可能不是它实际监听的端口，9014 再试一次
        if (port === 9014) {
          logStartup(`私有文件夹发送失败：${(error as Error).message}`)
          this.handleFolderError(taskId)
          return
        }
        logStartup(`私有文件夹发送：${port} 失败，改用 9014 重试`)
        try {
          await transfer.send(ip, folder, 9014)
          this.handleFolderDone(taskId, folder.root)
        } catch (retry: unknown) {
          logStartup(`私有文件夹发送失败：${(retry as Error).message}`)
          this.handleFolderError(taskId)
        }
      })
  }

  // 文件夹进度写回消息 meta，气泡里显示百分比；200 毫秒节流避免频繁重绘
  private updateFolderProgress(taskId: string, received: number, total: number): void {
    const now = Date.now()
    const finished = total > 0 && received >= total
    if (!finished && now - (this.folderProgressAt.get(taskId) ?? 0) < 200) return
    this.folderProgressAt.set(taskId, now)
    const group = this.groupFolderDownloads.get(taskId)
    const link = this.folderLinks.get(taskId)
    const messageId = group?.messageId ?? link?.messageId
    if (messageId === undefined) return
    const message = this.repos.messages.getMessage(messageId)
    if (message === null) return
    let meta: Record<string, unknown>
    try {
      meta = JSON.parse(message.meta) as Record<string, unknown>
    } catch {
      meta = {}
    }
    const size = total > 0 ? total : typeof meta.size === 'number' ? meta.size : received
    const nextMeta = JSON.stringify({
      ...meta,
      received: Math.min(received, size),
      size
    })
    this.repos.messages.setMeta(message.id, nextMeta)
    this.emit({ type: 'message', message: { ...message, meta: nextMeta } })
  }

  // 文件夹任务结束：写回气泡（接收方记录目录，发送方把状态推到已送达）
  private handleFolderDone(taskId: string, dir: string): void {
    this.folderProgressAt.delete(taskId)
    const group = this.groupFolderDownloads.get(taskId)
    if (group !== undefined) {
      this.groupFolderDownloads.delete(taskId)
      this.privateFolders?.forget(taskId)
      const message = this.repos.messages.getMessage(group.messageId)
      if (message !== null) {
        let meta: Record<string, unknown>
        try {
          meta = JSON.parse(message.meta) as Record<string, unknown>
        } catch {
          meta = {}
        }
        const nextMeta = JSON.stringify({
          ...meta,
          dir,
          size: group.size,
          received: group.size,
          done: true
        })
        this.repos.messages.setMeta(message.id, nextMeta)
        this.emit({ type: 'message', message: { ...message, meta: nextMeta } })
      }
      this.privateService?.sendRemindFile(
        group.ip,
        group.groupId,
        group.size,
        group.sourcePath,
        true
      )
      logStartup(`群文件夹接收完成 ${group.name} 大小=${group.size}`)
      return
    }
    const link = this.folderLinks.get(taskId)
    this.folderLinks.delete(taskId)
    if (link === undefined) return
    const message = this.repos.messages.getMessage(link.messageId)
    if (message === null) return
    let meta: Record<string, unknown>
    try {
      meta = JSON.parse(message.meta) as Record<string, unknown>
    } catch {
      meta = {}
    }
    if (meta.canceled === true) return
    const nextMeta = JSON.stringify({
      ...meta,
      dir,
      received: typeof meta.size === 'number' ? meta.size : 0,
      done: true
    })
    this.repos.messages.setMeta(message.id, nextMeta)
    const status = message.direction === 'out' ? 'delivered' : message.status
    if (message.direction === 'out') {
      this.repos.messages.setStatus(message.id, status)
    }
    this.emit({ type: 'message', message: { ...message, meta: nextMeta, status } })
  }

  private handleFolderError(taskId: string): void {
    this.folderProgressAt.delete(taskId)
    const group = this.groupFolderDownloads.get(taskId)
    if (group !== undefined) {
      this.groupFolderDownloads.delete(taskId)
      this.privateFolders?.forget(taskId)
      this.markGroupFolderFailed(group.messageId, '文件夹接收失败')
      return
    }
    const link = this.folderLinks.get(taskId)
    this.folderLinks.delete(taskId)
    if (link === undefined) return
    const message = this.repos.messages.getMessage(link.messageId)
    if (message === null) return
    let meta: Record<string, unknown>
    try {
      meta = JSON.parse(message.meta) as Record<string, unknown>
    } catch {
      meta = {}
    }
    if (meta.canceled === true) return
    if (message.direction === 'out') {
      this.repos.messages.setStatus(message.id, 'failed')
      this.emit({ type: 'message', message: { ...message, status: 'failed' } })
      return
    }
    const nextMeta = JSON.stringify({ ...meta, error: '接收失败' })
    this.repos.messages.setMeta(message.id, nextMeta)
    this.emit({ type: 'message', message: { ...message, meta: nextMeta } })
  }

  // 对端发 1020：只有本端作为发送方时才需要响应，接收方向暂不处理
  // 群资料推送：更新群信息并刷新会话标题
  // 会话就绪后核对本地群：只向群主所在的节点问一次群资料，群主才是这个群的权威。
  // 群已解散、或我们已被踢掉时拿不到 INFO，据此清掉本地残留
  private reconcileGroups(ip: string, userId: string): void {
    logStartup(`私有会话 ${ip} 用户号 ${userId}`)
    for (const group of this.repos.groups.list()) {
      if (group.master === '' || group.master !== userId) continue
      if (this.privateService?.sendGroupReqInfo(ip, group.id) !== true) continue
      this.groupInfoProbes.add(`${ip}|${group.id}`)
      logStartup(`私有群资料核对 ${ip} 群=${group.name} 群号=${group.id}`)
    }
  }

  // 群资料应答：带 INFO 就是群还在；只有群号没有 INFO 说明群已经不在了
  private handleGroupInfoRsp(
    ip: string,
    ret: number,
    groupId: string,
    info: PrivateGroupInfo | null
  ): void {
    const probed = this.groupInfoProbes.delete(`${ip}|${groupId}`)
    logStartup(`私有群资料应答 ${ip} 群号=${groupId} RET=${ret} 有资料=${info !== null}`)
    if (info !== null) {
      this.handleGroupInfo(ip, info)
      return
    }
    if (probed) this.handleGroupRemoved(ip, groupId, '已不存在')
  }

  private handleGroupInfo(ip: string, info: PrivateGroupInfo): void {
    try {
      logStartup(`私有群资料 ${ip} 群=${info.name} 群号=${info.id} 版本=${info.infoVersion}`)
      const previous = this.repos.groups.get(info.id)
      this.repos.groups.upsert({
        id: info.id,
        name: info.name,
        topic: info.topic,
        announcement: info.announcement,
        master: info.master,
        infoVersion: info.infoVersion,
        userVersion: info.userVersion,
        allowOtherAdd: info.allowOtherAdd,
        photoMd5: info.photoMd5,
        updatedAt: Date.now()
      })
      const conversation = this.repos.conversations.ensureGroup(info.id, info.name || '群聊')
      this.repos.conversations.setTitle(conversation.id, info.name || '群聊')
      this.emitConversation(conversation.id)
      this.emitGroup(info.id)
      if (previous !== null) {
        this.recordGroupNotices(conversation.id, previous, info)
      }
      this.fetchGroupPhoto(info.id, info.photoMd5)
    } catch (error) {
      logStartup(`私有群资料处理失败：${(error as Error).message}`)
    }
  }

  // 群资料被改过就在群会话里留一条系统提示；协议里没有操作者，只写改了哪个字段
  private recordGroupNotices(
    conversationId: string,
    previous: { name: string; topic: string; announcement: string },
    next: { name: string; topic: string; announcement: string }
  ): void {
    this.recordSystemNotices(conversationId, groupInfoNotices(previous, next))
  }

  // 群公告式的系统提示：居中显示在消息流里，和真实客户端的样式一致
  private recordSystemNotices(conversationId: string, texts: string[]): void {
    if (texts.length === 0) return
    for (const text of texts) {
      const message = this.repos.messages.insertIncoming(conversationId, text, 0, 'system')
      this.emit({ type: 'message', message })
    }
    this.repos.conversations.touch(conversationId, Date.now(), 0)
    this.emitConversation(conversationId)
  }

  // 成员表整份推送时按差集写成员变动提示
  private recordMemberNotices(
    conversationId: string,
    previous: PrivateGroupMember[],
    next: PrivateGroupMember[]
  ): void {
    this.recordSystemNotices(conversationId, memberChangeNotices(previous, next))
  }

  // 成员列表推送：建群或成员变动时整份下发，收到就以这份为准
  private handleGroupUsers(
    ip: string,
    info: PrivateGroupInfo,
    members: PrivateGroupMember[]
  ): void {
    try {
      logStartup(`私有群成员 ${ip} 群=${info.name} 群号=${info.id} 成员=${members.length}`)
      const known = this.repos.groups.get(info.id) !== null
      const previous = known ? this.repos.groups.members(info.id) : []
      this.repos.groups.replaceMembers(info.id, members)
      this.handleGroupInfo(ip, info)
      if (known) {
        const conversation = this.repos.conversations.ensureGroup(info.id, info.name || '群聊')
        this.recordMemberNotices(conversation.id, previous, members)
      }
      this.emitConversation(groupConversationId(info.id))
    } catch (error) {
      logStartup(`私有群成员处理失败：${(error as Error).message}`)
    }
  }

  // 群消息：没有 ACK，按 MSG_ID 去重后落库；图片和文件各自走自己的拉取流程
  private handleGroupMessage(
    ip: string,
    groupId: string,
    msgId: number,
    text: string,
    images: PrivateImageRef[],
    files: PrivateGroupFileRef[],
    segments: PrivateContentSegment[],
    payloadId: string
  ): void {
    try {
      const group = this.repos.groups.get(groupId)
      const title = group?.name || '群聊'
      const conversation = this.repos.conversations.ensureGroup(groupId, title)
      const senderId = this.privateService?.peerUserId(ip) ?? ''
      const senderName = this.repos.groups
        .members(groupId)
        .find((member) => member.userId === senderId)?.name
      if (files.length > 0) {
        for (const file of files) {
          if (file.folder) {
            this.receiveGroupFolder(ip, conversation, groupId, msgId, file)
          } else {
            this.receiveGroupFile(ip, conversation, groupId, msgId, text, file)
          }
        }
        return
      }
      const stickers = images.filter((ref) => ref.sticker === true)
      const photos = images.filter((ref) => ref.sticker !== true)
      const metaRecord: Record<string, unknown> = {
        source: 'private-group',
        groupId,
        senderId,
        senderName: senderName ?? ip
      }
      if (payloadId !== '') metaRecord.nwtPayloadId = payloadId
      if (stickers.length > 0) metaRecord.sticker = stickers[0].value
      if (segments.length > 0) metaRecord.segments = segments
      const meta = JSON.stringify(metaRecord)
      const body = text === '' && stickers.length > 0 ? '[表情]' : text
      const message = this.repos.messages.insertIncoming(conversation.id, body, msgId, 'text', meta)
      this.repos.conversations.touch(conversation.id, message.createdAt, 1)
      this.emit({ type: 'message', message })
      this.emitConversation(conversation.id)
      this.emitGateway({
        kind: 'text-in',
        imMessageId: message.id,
        conversationId: conversation.id,
        conversationType: 'group',
        sender: {
          protocolId: senderId,
          username: senderName ?? senderId,
          displayName: senderName ?? ip,
          hostname: ''
        },
        text: body,
        timestamp: message.createdAt
      })
      if (photos.length > 0) {
        this.requestImages(ip, message.id, photos, conversation.id)
      }
      logStartup(`私有群消息 ${title} MSG_ID=${msgId} 来自 ${senderName ?? ip}`)
    } catch (error) {
      logStartup(`私有群消息处理失败：${(error as Error).message}`)
    }
  }

  // 群撤回也是一条 3011，按 retrieve.v 找回原消息，删掉后留一条系统提示
  private handleGroupRecall(ip: string, groupId: string, msgId: number, targetId: string): void {
    void msgId
    const conversationId = `group:${groupId}`
    const message = this.repos.messages.findByPayloadId(conversationId, targetId)
    if (message === null) {
      logStartup(`群撤回找不到原消息 群=${groupId} 目标=${targetId}`)
      return
    }
    const senderId = this.privateService?.peerUserId(ip) ?? ''
    const senderName =
      this.repos.groups.members(groupId).find((member) => member.userId === senderId)?.name ?? ip
    this.dropMessage(conversationId, message.id)
    const notice = this.repos.messages.insertIncoming(
      conversationId,
      `${senderName} 撤回了一条消息`,
      0,
      'system'
    )
    this.repos.conversations.touch(conversationId, Date.now(), 0)
    this.emit({ type: 'message-removed', conversationId, messageId: message.id })
    this.emit({ type: 'message', message: notice })
    this.emitConversation(conversationId)
    logStartup(`群撤回消息 群=${groupId} 目标=${targetId} 来自=${senderName}`)
  }

  // 群文件夹：消息里只有 share id，发 5006 带上本机生成的通道号，发送方随后连我们的文件夹端口
  private receiveGroupFolder(
    ip: string,
    conversation: ConversationInfo,
    groupId: string,
    msgId: number,
    file: PrivateGroupFileRef
  ): void {
    const service = this.privateService
    const transfer = this.privateFolders
    if (service === null || transfer === null) return
    const peer = this.peerForIp(ip)
    const name = sanitizeFileName(file.name) || '收到的文件夹'
    const saveDir = join(this.receiveDirFor(peer.key, peer.name), name)
    mkdirSync(saveDir, { recursive: true })
    const channelId = randomBytes(16).toString('hex')
    const senderId = service.peerUserId(ip) ?? ''
    const senderName = this.repos.groups
      .members(groupId)
      .find((member) => member.userId === senderId)?.name
    const meta = JSON.stringify({
      source: 'private-group-folder',
      groupId,
      senderId,
      senderName: senderName ?? ip,
      shareId: file.shareId,
      dir: saveDir,
      incoming: true,
      size: 0,
      done: false
    })
    const message = this.repos.messages.insertIncoming(
      conversation.id,
      file.name,
      msgId,
      'folder',
      meta
    )
    this.repos.conversations.touch(conversation.id, message.createdAt, 1)
    this.emit({ type: 'message', message })
    this.emitConversation(conversation.id)
    transfer.registerIncoming({ taskId: channelId, name, saveDir, size: 0 })
    this.groupFolderDownloads.set(channelId, {
      ip,
      groupId,
      conversationId: conversation.id,
      messageId: message.id,
      name,
      saveDir,
      sourcePath: file.path,
      size: 0
    })
    const reqId = (this.groupRequestSeq = (this.groupRequestSeq + 1) >>> 0)
    service.sendShareDownloadFolder(ip, reqId, file.shareId, channelId)
    logStartup(`群文件夹请求 ${file.name} share=${file.shareId} 通道=${channelId}`)
  }

  private markGroupFolderFailed(messageId: number, error: string): void {
    const message = this.repos.messages.getMessage(messageId)
    if (message === null) return
    let meta: Record<string, unknown>
    try {
      meta = JSON.parse(message.meta) as Record<string, unknown>
    } catch {
      meta = {}
    }
    const nextMeta = JSON.stringify({ ...meta, done: false, error })
    this.repos.messages.setMeta(message.id, nextMeta)
    this.repos.messages.setStatus(message.id, 'failed')
    this.emit({ type: 'message', message: { ...message, meta: nextMeta, status: 'failed' } })
  }

  // 群文件：消息里只有 share id，先发 5004 问发送方要文件号，再用文件通道拉
  private receiveGroupFile(
    ip: string,
    conversation: ConversationInfo,
    groupId: string,
    msgId: number,
    text: string,
    file: PrivateGroupFileRef
  ): void {
    const service = this.privateService
    if (service === null) return
    const peer = this.peerForIp(ip)
    const saveDir = this.receiveDirFor(peer.key, peer.name)
    mkdirSync(saveDir, { recursive: true })
    const savePath = join(saveDir, sanitizeFileName(file.name) || '收到的文件')
    const fileTaskId = `gf${file.shareId.slice(0, 12)}`
    const now = Date.now()
    const senderId = service.peerUserId(ip) ?? ''
    const senderName = this.repos.groups
      .members(groupId)
      .find((member) => member.userId === senderId)?.name
    const meta = JSON.stringify({
      source: 'private-group-file',
      groupId,
      senderId,
      senderName: senderName ?? ip,
      shareId: file.shareId,
      fileTaskId
    })
    const message = this.repos.messages.insertIncoming(
      conversation.id,
      file.name,
      msgId,
      'file',
      meta
    )
    this.repos.conversations.touch(conversation.id, message.createdAt, 1)
    this.emit({ type: 'message', message })
    this.emitConversation(conversation.id)
    const task: FileTaskInfo = {
      id: fileTaskId,
      messageId: message.id,
      conversationId: conversation.id,
      direction: 'in',
      name: file.name,
      size: file.size,
      mtime: 0,
      fileId: file.shareId,
      packetId: 0,
      path: savePath,
      state: 'offered',
      received: 0,
      error: '',
      createdAt: now,
      updatedAt: now
    }
    this.repos.files.upsert(task)
    this.emit({ type: 'file', file: task })
    const reqId = (this.groupRequestSeq = (this.groupRequestSeq + 1) >>> 0)
    this.groupDownloads.set(reqId, {
      ip,
      groupId,
      conversationId: conversation.id,
      messageId: message.id,
      fileTaskId,
      name: file.name,
      size: file.size,
      savePath,
      saveDir,
      text,
      sourcePath: file.path
    })
    service.sendShareDownload(ip, reqId, file.shareId)
    logStartup(`群文件请求 ${file.name} share=${file.shareId} 发送方=${ip}`)
  }

  // 成员来要文件：回文件号，之后它会连本机文件端口拉数据
  private handleGroupShareDownload(ip: string, reqId: number, shareId: string): void {
    const share = this.groupShares.get(shareId)
    if (share === undefined) {
      logStartup(`群文件请求 ${ip} 的 share ${shareId} 不在本机`)
      return
    }
    const session = [...this.groupFileTransfers.values()].find((item) => item.shareId === shareId)
    if (session !== undefined) {
      const member = resolveGroupFileMember(session.targets, {
        remoteUserId: this.privateService?.peerUserId(ip) ?? '',
        remoteIp: ip
      })
      this.updateGroupFileMember(session, {
        key: member.key,
        userId: member.userId,
        name: member.name,
        ip: member.ip,
        state: 'transferring',
        at: Date.now()
      })
    }
    this.privateService?.sendShareDownloadRsp(
      ip,
      reqId,
      share.fileId,
      share.size,
      String(share.modified)
    )
    logStartup(`群文件应答 ${ip} 文件号=${share.fileId} 大小=${share.size}`)
  }

  // 群成员来要文件夹：回 5007、发 1020，然后连它的文件夹端口把清单和数据推过去
  private handleGroupFolderDownload(
    ip: string,
    reqId: number,
    shareId: string,
    channelId: string
  ): void {
    const service = this.privateService
    const transfer = this.privateFolders
    if (service === null || transfer === null) return
    const folder = this.groupShares.get(shareId)?.folder
    if (folder === undefined) {
      logStartup(`群文件夹请求 ${ip} 的 share ${shareId} 不在本机`)
      service.sendShareDownloadFolderRsp(ip, reqId, channelId, 1)
      return
    }
    service.sendShareDownloadFolderRsp(ip, reqId, channelId, 0)
    service.sendReverseFolderReq(ip, channelId)
    const advertised = service.peerFolderPort(ip)
    const port = advertised > 0 ? advertised : 9014
    const outgoing: OutgoingFolder = { ...folder, taskId: channelId }
    logStartup(`群文件夹推送 ${ip}:${port} 通道=${channelId} 大小=${outgoing.size}`)
    void transfer
      .send(ip, outgoing, port)
      .then(() => {
        logStartup(`群文件夹推送完成 通道=${channelId}`)
        this.settleGroupFolder(shareId, true)
      })
      .catch(async (error: unknown) => {
        if (port === 9014) {
          logStartup(`群文件夹推送失败：${(error as Error).message}`)
          this.settleGroupFolder(shareId, false)
          return
        }
        logStartup(`群文件夹推送：${port} 失败，改用 9014 重试`)
        try {
          await transfer.send(ip, outgoing, 9014)
          logStartup(`群文件夹推送完成 通道=${channelId}`)
          this.settleGroupFolder(shareId, true)
        } catch (retry: unknown) {
          logStartup(`群文件夹推送失败：${(retry as Error).message}`)
          this.settleGroupFolder(shareId, false)
        }
      })
  }

  // 成员推送全部结束后再决定气泡状态：有一个成功就算发出，全失败才标失败
  private settleGroupFolder(shareId: string, ok: boolean): void {
    const state = this.groupFolderStates.get(shareId)
    if (state === undefined) return
    if (ok) state.ok += 1
    else state.failed += 1
    if (state.ok + state.failed < state.total) return
    this.groupFolderStates.delete(shareId)
    if (state.ok > 0) return
    const message = this.repos.messages.getMessage(state.messageId)
    if (message === null) return
    let meta: Record<string, unknown>
    try {
      meta = JSON.parse(message.meta) as Record<string, unknown>
    } catch {
      meta = {}
    }
    const nextMeta = JSON.stringify({ ...meta, error: '成员都没能收到这个文件夹' })
    this.repos.messages.setMeta(message.id, nextMeta)
    this.repos.messages.setStatus(message.id, 'failed')
    this.emit({ type: 'message', message: { ...message, meta: nextMeta, status: 'failed' } })
  }

  // 发送方接受了文件夹请求：等它连过来推数据
  private handleGroupFolderResponse(
    ip: string,
    _reqId: number,
    err: number,
    channelId: string
  ): void {
    const ctx = this.groupFolderDownloads.get(channelId)
    if (ctx === undefined) return
    if (err !== 0) {
      this.groupFolderDownloads.delete(channelId)
      this.privateFolders?.forget(channelId)
      this.markGroupFolderFailed(ctx.messageId, `发送方拒绝（ERR=${err}）`)
      return
    }
    logStartup(`群文件夹已接受 ${ip} 通道=${channelId} 等待推送`)
  }

  // 发送方回了文件号：连它的文件端口，用文件通道把数据收下来
  private handleGroupShareResponse(
    ip: string,
    reqId: number,
    err: number,
    fileId: number,
    fileSize: number,
    lastModify: string
  ): void {
    const ctx = this.groupDownloads.get(reqId)
    this.groupDownloads.delete(reqId)
    const transfer = this.privateFiles
    const service = this.privateService
    if (ctx === undefined || transfer === null || service === null) return
    if (err !== 0 || fileId <= 0) {
      this.updateGroupFileTask(ctx.fileTaskId, 'failed', 0, `发送方拒绝（ERR=${err}）`)
      return
    }
    const port = service.peerFilePort(ip)
    if (port <= 0) {
      this.updateGroupFileTask(ctx.fileTaskId, 'failed', 0, '对端没有公布文件通道端口')
      return
    }
    this.privateFileTasks.set(fileId, {
      fileTaskId: ctx.fileTaskId,
      direction: 'in',
      taskId: String(fileId),
      ip
    })
    transfer.registerIncoming({
      fileId,
      name: ctx.name,
      size: fileSize,
      savePath: ctx.savePath,
      saveDir: ctx.saveDir
    })
    this.updateGroupFileTask(ctx.fileTaskId, 'transferring', 0, '')
    void this.receiveGroupFileFrom(transfer, ip, port, fileId, service.peerUserId(ip))
      .then(() => {
        this.handlePrivateFileDone(fileId, ctx.savePath)
        // 收完给发送方发回执，群里的其他成员据此看到“谁下载了”
        service.sendRemindFile(ip, ctx.groupId, ctx.size, ctx.sourcePath, false)
      })
      .catch((error: unknown) => {
        const message = (error as Error).message
        logStartup(`群文件接收失败 ${ctx.name} 文件号=${fileId}：${message}`)
        this.updateGroupFileTask(ctx.fileTaskId, 'failed', 0, message)
      })
    logStartup(
      `群文件开始接收 ${ctx.name} 文件号=${fileId} 大小=${fileSize} 修改时间=${lastModify}`
    )
  }

  // 真实客户端拉离线文件连的是对端的 9013，公布的文件端口反而可能是关的；先试 9013
  private async receiveGroupFileFrom(
    transfer: PrivateFileTransfer,
    ip: string,
    port: number,
    fileId: number,
    peerUserId: string
  ): Promise<void> {
    try {
      await transfer.receive(ip, 9013, fileId, peerUserId)
    } catch (error) {
      if (port === 9013 || port <= 0) throw error
      logStartup(`群文件接收 9013 失败，改用对端公布的 ${port} 重试`)
      await transfer.receive(ip, port, fileId, peerUserId)
    }
  }

  // 群成员下载完文件后的回执：把下载者名字与结果写到发送方那条文件消息上
  private handleGroupFileRemind(
    ip: string,
    groupId: string,
    name: string,
    size: number,
    folder: boolean
  ): void {
    try {
      const base = name.split(/[\\/]/).pop() ?? name
      const conversationId = groupConversationId(groupId)
      const senderId = this.privateService?.peerUserId(ip) ?? ''
      if (!folder) {
        const candidates = this.repos.messages
          .listAll(conversationId)
          .filter((item) => item.direction === 'out' && item.kind === 'file' && item.text === base)
        const message = candidates[candidates.length - 1]
        if (message === undefined) return
        const member = resolveGroupFileMember(
          this.repos.groups.members(groupId).map((item) => ({
            userId: item.userId,
            name: item.name,
            ip: this.privateService?.peerIpByUserId(item.userId) ?? ''
          })),
          { remoteUserId: senderId, remoteIp: ip }
        )
        const nextMeta = this.applyGroupFileMember(message, {
          key: member.key,
          userId: member.userId,
          name: member.name,
          ip: member.ip,
          state: 'done',
          received: size,
          at: Date.now()
        })
        const session = [...this.groupFileTransfers.values()].find(
          (item) => item.messageId === message.id
        )
        if (session !== undefined) this.settleGroupFileProgress(session, nextMeta)
        logStartup(`群文件回执 ${base} 下载者=${member.name} 大小=${size}`)
        return
      }
      const candidates = this.repos.messages
        .listAll(conversationId)
        .filter((item) => item.direction === 'out' && item.kind === 'folder' && item.text === base)
      const message = candidates[candidates.length - 1] ?? null
      if (message === null) return
      let meta: Record<string, unknown>
      try {
        meta = JSON.parse(message.meta) as Record<string, unknown>
      } catch {
        meta = {}
      }
      const downloader =
        this.repos.groups.members(groupId).find((member) => member.userId === senderId)?.name ?? ip
      const previous = Array.isArray(meta.downloadedBy)
        ? (meta.downloadedBy as unknown[]).filter(
            (item): item is string => typeof item === 'string'
          )
        : []
      if (previous.includes(downloader)) return
      const nextMeta = JSON.stringify({
        ...meta,
        downloadedBy: [...previous, downloader]
      })
      this.repos.messages.setMeta(message.id, nextMeta)
      this.emit({ type: 'message', message: { ...message, meta: nextMeta } })
      logStartup(`群文件夹回执 ${base} 下载者=${downloader} 大小=${size}`)
    } catch (error) {
      logStartup(`群文件回执处理失败：${(error as Error).message}`)
    }
  }

  // 群被解散或本端被踢：整段会话连消息一起移除，并像真实客户端那样弹窗告知原因
  private handleGroupRemoved(ip: string, groupId: string, reason: string): void {
    const group = this.repos.groups.get(groupId)
    const groupName = group?.name ?? '群聊'
    const masterName =
      this.repos.groups.members(groupId).find((member) => member.userId === group?.master)?.name ??
      '群主'
    logStartup(`私有群 ${ip} 收到${reason} 群=${groupName}`)
    this.removeGroupLocally(groupId, reason)
    if (reason === '被移出') {
      this.showInfoDialog(`您已被群主【${masterName}】从群【${groupName}】中移除。`)
    } else if (reason === '解散') {
      this.showInfoDialog(`群【${groupName}】已被群主【${masterName}】解散。`)
    }
  }

  private showInfoDialog(message: string): void {
    const window = this.window
    if (window === null) return
    void dialog.showMessageBox(window, {
      type: 'info',
      title: this.appInfo.name,
      message,
      buttons: ['确定'],
      noLink: true
    })
  }

  // 其它成员退群：从成员表里去掉他，并留一条公告
  private handleGroupMemberExit(ip: string, groupId: string): void {
    const senderId = this.privateService?.peerUserId(ip) ?? ''
    const previous = this.repos.groups.members(groupId)
    const leaver = previous.find((member) => member.userId === senderId)
    const members = previous.filter((member) => member.userId !== senderId)
    logStartup(`私有群成员退群 ${ip} 群=${groupId} 剩余=${members.length}`)
    this.repos.groups.replaceMembers(groupId, members)
    if (leaver !== undefined) {
      const group = this.repos.groups.get(groupId)
      const conversation = this.repos.conversations.ensureGroup(groupId, group?.name || '群聊')
      this.recordSystemNotices(conversation.id, [memberExitNotice(leaver)])
    }
    this.emitGroup(groupId)
    this.emitConversation(groupConversationId(groupId))
  }

  // 成员来拉群资料：把本机保存的群资料回给他
  private handleGroupReqInfo(ip: string, groupId: string): void {
    const info = this.repos.groups.get(groupId)
    if (info === null) return
    this.privateService?.sendGroupInfoRsp(ip, {
      id: info.id,
      name: info.name,
      master: info.master,
      topic: info.topic,
      announcement: info.announcement,
      infoVersion: info.infoVersion,
      userVersion: info.userVersion,
      allowOtherAdd: info.allowOtherAdd,
      photoMd5: info.photoMd5
    })
  }

  private updateGroupFileTask(
    fileTaskId: string,
    state: FileTaskInfo['state'],
    received: number,
    error: string
  ): void {
    const task = this.repos.files.get(fileTaskId)
    if (task === null) return
    const next: FileTaskInfo = { ...task, state, received, error, updatedAt: Date.now() }
    this.repos.files.upsert(next)
    this.emit({ type: 'file', file: next })
  }

  private handlePrivateFolderReverse(ip: string, taskId: string): void {
    logStartup(`私有文件夹反向请求 ${ip} 任务 ${taskId}`)
  }

  // 研究用：主动向对端发一个文件夹邀请，让真实客户端扮演接收方，
  // 它连上我们的文件夹端口后发的第一帧就是接收方开始帧的样本
  // 发文件夹：先发 1013 邀请，对端回 1015 后再由 folder transfer 连过去推数据
  async sendFolder(conversationId: string, path: string): Promise<void> {
    const conversation = this.repos.conversations.get(conversationId)
    if (conversation === null || conversation.peerKey === null) {
      throw new Error('会话不存在')
    }
    const peer = this.repos.peers.get(conversation.peerKey)
    const service = this.privateService
    const transfer = this.privateFolders
    if (peer === null || service === null || transfer === null) {
      throw new Error('联系人不在线')
    }
    if (!service.isReady(peer.ip)) {
      throw new Error('内网通私有会话未就绪')
    }
    const info = scanFolder(path)
    const taskId = randomBytes(16).toString('hex')
    const sent = service.sendFolderOffer(peer.ip, {
      taskId,
      name: path,
      size: info.totalSize,
      maxItemPath: info.maxPath,
      maxItemSize: info.maxSize
    })
    this.folderOutgoing.set(taskId, {
      taskId,
      name: path,
      root: path,
      size: info.totalSize,
      items: info.items.map((item) => ({
        name: item.name,
        dir: item.dir,
        size: item.size,
        time: item.time
      }))
    })
    // 邀请发出去就落到聊天记录，状态先置为已发送
    const message = this.repos.messages.insertOutgoing(
      conversationId,
      basename(path),
      this.nextPrivateMessageId(),
      'folder',
      JSON.stringify({
        source: 'private-folder',
        taskId,
        size: info.totalSize,
        count: info.items.length,
        dir: path,
        phase: 'waiting'
      })
    )
    this.folderLinks.set(taskId, { conversationId, messageId: message.id })
    this.repos.messages.setStatus(message.id, 'waiting')
    this.repos.conversations.touch(conversationId, message.createdAt, 0)
    this.emit({ type: 'message', message: { ...message, status: 'waiting' } })
    this.emitConversation(conversationId)
    logStartup(
      `私有文件夹发送：邀请 ${peer.ip} 任务=${taskId} 名称=${path} 大小=${info.totalSize} ` +
        `项数=${info.items.length} 已交给 ENet=${sent}`
    )
  }

  private importLegacyHistory(): void {
    if (this.repos.conversations.list().length > 0) {
      return
    }
    const candidates = [
      app.getPath('userData'),
      process.cwd(),
      join(app.getPath('documents'), 'nwt'),
      join(app.getPath('appData'), 'nwt'),
      join(app.getPath('home'), 'nwt'),
      join(app.getPath('downloads'), 'nwt')
    ]
    for (const dir of candidates) {
      if (!existsSync(join(dir, 'history.jsonl'))) {
        continue
      }
      const result = importLegacyHistory(this.db, dir)
      logStartup(`legacy import ${dir}: ${result.imported} imported, ${result.skipped} skipped`)
      if (result.imported > 0) {
        this.emit({ type: 'peers', peers: this.peerList() })
      }
      break
    }
  }

  async stop(): Promise<void> {
    this.started = false
    await this.stopGateway()
    if (this.presenceTimer !== null) {
      clearInterval(this.presenceTimer)
      this.presenceTimer = null
    }
    if (this.presenceSyncTimer !== null) {
      clearTimeout(this.presenceSyncTimer)
      this.presenceSyncTimer = null
    }
    if (this.macSyncTimer !== null) {
      clearTimeout(this.macSyncTimer)
      this.macSyncTimer = null
    }
    if (this.peersFlushTimer !== null) {
      clearTimeout(this.peersFlushTimer)
      this.peersFlushTimer = null
    }
    for (const timer of this.imageCardTimers.values()) clearTimeout(timer)
    this.imageCardTimers.clear()
    this.pendingImageCards.clear()
    this.imageCardReadyAt.clear()
    this.notifications.stop()
    const privateService = this.privateService
    this.privateService = null
    const privateFiles = this.privateFiles
    this.privateFiles = null
    this.privateFolders?.stop()
    this.privateFolders = null
    this.privateReceipts.clear()
    this.privateOutstanding.clear()
    this.privateFileTasks.clear()
    this.privateImagePushes.clear()
    this.groupFileTransfers.clear()
    this.groupFileProgressAt.clear()
    this.privateIncomingFiles.clear()
    this.privateFolderOffers.clear()
    this.folderOutgoing.clear()
    this.folderLinks.clear()
    this.stopPrivateSweep()
    // 先停私有会话：它对每个在线对端发 DISCONNECT，不能排在异步文件通道后面，
    // 否则进程可能在 await 期间退出，对端要等 30 多秒的重传超时才显示离线
    const closing: Array<Promise<void>> = []
    if (privateService !== null) {
      closing.push(privateService.stop())
    }
    if (privateFiles !== null) {
      closing.push(privateFiles.stop())
    }
    await Promise.all(closing)
  }

  snapshot(): AppSnapshot {
    const settings = this.settings.get()
    const conversations = this.repos.conversations.list()
    return {
      local: {
        name: settings.identity.displayName,
        account: settings.identity.account,
        host: settings.identity.hostName,
        status: settings.identity.status,
        online: this.started,
        version: this.appInfo.version,
        privateUserId: privateUserId(settings),
        avatarMd5: settings.identity.avatarMd5
      },
      peers: this.peerList(),
      conversations,
      groups: this.repos.groups.list().map((group) => this.groupInfoOf(group.id)),
      files: this.repos.files.list(),
      staged: this.staged.all(),
      unread: conversations.reduce((total, item) => total + item.unread, 0)
    }
  }

  // 头像文件还没取回来时不把 md5 发给界面，避免渲染出坏图
  private peerList(): PeerInfo[] {
    const service = this.privateService
    const registered = new Map(this.registry.getPeers().map((item) => [item.key, item]))
    return this.repos.peers.list().map((peer) => {
      const md5 = peer.avatarMd5 ?? ''
      const ips = this.registry.ipsForPeer(peer.key)
      const addresses = ips.length > 0 ? ips : [peer.ip]
      const ready = service !== null && addresses.some((ip) => service.isReady(ip))
      // 只有该地址当前归属的联系人记录才能用发现报文维持在线，
      // 同一地址上的历史重复记录不能跟着一起亮
      const owner = this.registry.peerKeyForIp(peer.ip) === peer.key
      const discovered = owner && this.discoveredRecently(peer.ip, this.discoveryTtlMs)
      return {
        ...applyPresence(peer, {
          online: (registered.get(peer.key)?.online ?? false) || discovered,
          ready,
          privateUserId:
            addresses.map((ip) => service?.peerUserId(ip) ?? '').find((id) => id !== '') ?? ''
        }),
        avatarMd5: md5 !== '' && this.avatars.has(md5) ? md5 : ''
      }
    })
  }

  // 读取对端网卡地址并按 MAC 归并同一台机器的历史重复联系人
  private syncPeerMacs(): void {
    void this.resolvePeerMacTable().catch((error: unknown) => {
      logStartup(`读取网卡地址表失败: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  // 启动和刷新后等握手稳定，再做一次网卡归并，避免刚连上时用的是旧记录
  private scheduleMacSync(delayMs: number): void {
    if (this.macSyncTimer !== null) clearTimeout(this.macSyncTimer)
    this.macSyncTimer = setTimeout(() => {
      this.macSyncTimer = null
      this.syncPeerMacs()
    }, delayMs)
    this.macSyncTimer.unref()
  }

  private async resolvePeerMacTable(): Promise<void> {
    const peers = this.repos.peers.list().filter((peer) => peer.ip !== '')
    if (peers.length === 0) return
    const table = await lookupMacTable(this.privateService?.localAddress ?? '')
    const now = Date.now()
    const macs = new Set<string>()
    for (const peer of peers) {
      const mac = table.get(peer.ip)
      if (mac === undefined) continue
      this.macLookupAt.set(peer.ip, now)
      this.repos.peers.setMacByIp(peer.ip, mac)
      macs.add(mac)
    }
    for (const mac of macs) {
      try {
        this.autoMergeByMac(mac)
      } catch (error) {
        logStartup(
          `按网卡合并失败 ${mac}: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }

  private safeResolvePeerMac(ip: string, force = false): void {
    void this.resolvePeerMac(ip, force).catch((error: unknown) => {
      logStartup(
        `读取网卡地址失败 ${ip}: ${error instanceof Error ? error.message : String(error)}`
      )
    })
  }

  private async resolvePeerMac(ip: string, force = false): Promise<void> {
    if (ip === '') return
    const now = Date.now()
    if (!force && now - (this.macLookupAt.get(ip) ?? 0) < 60_000) return
    this.macLookupAt.set(ip, now)
    const mac = await lookupMac(ip, this.privateService?.localAddress ?? '')
    if (mac === '') return
    // 只记录网卡地址；自动合并只在启动或手动刷新时执行，避免运行中反复改联系人
    this.repos.peers.setMacByIp(ip, mac)
  }

  private autoMergeStoredMacs(): void {
    const macs = new Set(
      this.repos.peers
        .list()
        .map((peer) => peer.mac ?? '')
        .filter((mac) => mac !== '')
    )
    for (const mac of macs) {
      try {
        this.autoMergeByMac(mac)
      } catch (error) {
        logStartup(
          `按网卡合并失败 ${mac}: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }

  private autoMergeByMac(mac: string): void {
    const peers = this.repos.peers.byMac(mac)
    if (peers.length < 2) return
    // 只合并同一地址上的历史记录：会话按地址建立，跨地址合并会把还活着的会话拆开
    const byIp = new Map<string, typeof peers>()
    for (const peer of peers) {
      if (peer.ip === '') continue
      const group = byIp.get(peer.ip) ?? []
      group.push(peer)
      byIp.set(peer.ip, group)
    }
    for (const [ip, group] of byIp) {
      if (group.length < 2) continue
      const keep = chooseMacKeepPeer(group, (peer) => this.peerIsOnline(peer.key))
      if (keep === null) continue
      const sources = group.filter((peer) => peer.key !== keep.key)
      if (sources.length === 0) continue
      const result = mergePeerRecords(
        this.db,
        keep.key,
        sources.map((peer) => peer.key)
      )
      for (const source of sources) {
        this.registry.forget(source.key)
      }
      // 同一地址共用一条会话，这里不断开，避免对端重连造成在线状态闪烁
      logStartup(
        `按网卡自动合并联系人 MAC=${mac} 地址=${ip} 目标=${keep.key} 来源=${sources.map((peer) => peer.key).join(',')} 消息=${result.messages}`
      )
      this.emit({ type: 'peers', peers: this.peerList() })
      const conversation = this.repos.conversations.get(directConversationId(keep.key))
      if (conversation !== null) {
        this.emit({ type: 'conversation', conversation })
      }
      for (const source of sources) {
        this.emit({
          type: 'conversation-removed',
          conversationId: directConversationId(source.key)
        })
      }
    }
  }

  private peerIsOnline(key: string): boolean {
    const peer = this.repos.peers.get(key)
    if (peer === null) return false
    const registered = this.registry.getPeers().find((item) => item.key === key)
    // 同一地址可能对应多条历史记录，以注册表里这一条的在线状态为准
    if (registered !== undefined) return registered.online
    return this.privateService?.isReady(peer.ip) ?? false
  }

  listMessages(request: MessagesListRequest): MessagesPage {
    return this.repos.messages.list(request.conversationId, request.beforeId, request.limit ?? 50)
  }

  // 历史窗口的搜索与跳转
  searchMessages(request: MessagesSearchRequest): MessagesSearchResult {
    return this.repos.messages.search(request)
  }

  messagesAround(request: MessagesAroundRequest): MessagesPage {
    return this.repos.messages.around(
      request.conversationId,
      request.messageId,
      request.limit ?? 40
    )
  }

  sendText(request: MessagesSendRequest): SendTextResult {
    const conversation = this.repos.conversations.get(request.conversationId)
    if (conversation === null) {
      throw new Error('会话不存在')
    }
    if (conversation.kind === 'group') {
      return { message: this.sendGroupText(conversation, request.text).message }
    }
    if (conversation.peerKey === null) {
      throw new Error('会话不存在')
    }
    const peer = this.repos.peers.get(conversation.peerKey)
    if (peer === null) {
      throw new Error('联系人不存在')
    }
    const privateService = this.privateService
    if (privateService === null) {
      throw new Error('内网通私有会话未就绪')
    }
    const payloadId = createPayloadId()
    const requestReadReceipts = this.settings.get().messages.requestReadReceipts
    // 只有对端在线且会话就绪才立即发出；其余情况先排队，收到 X_READY 再补发
    const ready = peer.online && privateService.isReady(peer.ip)
    const msgId = ready ? this.allocatePrivateSeq() : 0
    const message = this.recordOutgoing(
      conversation.id,
      request.text,
      msgId,
      undefined,
      JSON.stringify({ nwtPayloadId: payloadId, readReceiptRequested: requestReadReceipts })
    )
    debugLog('message', '发送文字', {
      conversationId: conversation.id,
      peerKey: peer.key,
      ip: peer.ip,
      msgId,
      textLength: request.text.length,
      ready,
      requestReadReceipts
    })
    if (
      ready &&
      privateService.sendText(peer.ip, msgId, request.text, payloadId, requestReadReceipts)
    ) {
      this.repos.messages.setStatus(message.id, 'sending')
      this.trackPrivateSend(peer.ip, conversation.id, msgId)
    } else {
      privateService.ensureSession(peer.ip)
      this.repos.messages.setStatus(message.id, 'queued')
      logStartup(`离线消息排队 会话=${conversation.id} 消息=${message.id}`)
    }
    this.repos.conversations.touch(conversation.id, message.createdAt, 0)
    const updated = this.repos.messages.getMessage(message.id) ?? message
    this.emit({ type: 'message', message: updated })
    this.emitConversation(conversation.id)
    return { message: updated }
  }

  // 输入中：只对一对一在线联系人发送，三秒节流一次
  notifyTyping(conversationId: string): void {
    const service = this.privateService
    if (service === null) return
    const conversation = this.repos.conversations.get(conversationId)
    if (conversation === null || conversation.kind !== 'direct' || conversation.peerKey === null) {
      return
    }
    const now = Date.now()
    if (now - (this.typingSentAt.get(conversationId) ?? 0) < 3000) return
    const peer = this.repos.peers.get(conversation.peerKey)
    if (peer === null || !peer.online) return
    if (service.sendTyping(peer.ip)) {
      this.typingSentAt.set(conversationId, now)
    }
  }

  // 群消息逐个成员投递：按成员的用户号找到对端 IP，只发给会话就绪的人
  // allowEmpty 供 Agent 网关使用：没人在线时也记一条 failed 消息，而不是抛错
  private sendGroupText(
    conversation: ConversationInfo,
    text: string,
    options: { allowEmpty?: boolean } = {}
  ): { message: MessageInfo; delivered: number } {
    const groupId = conversation.id.startsWith('group:') ? conversation.id.slice(6) : ''
    const service = this.privateService
    if (groupId === '' || service === null) {
      throw new Error('内网通私有会话未就绪')
    }
    const members = this.repos.groups.members(groupId)
    const selfId = privateUserId(this.settings.get())
    const msgId = this.allocatePrivateSeq()
    const payloadId = createPayloadId()
    let delivered = 0
    for (const member of members) {
      if (member.userId === selfId) continue
      const ip = service.peerIpByUserId(member.userId)
      if (ip === null) continue
      if (service.isReady(ip) && service.sendGroupMessage(ip, groupId, msgId, text, payloadId)) {
        delivered += 1
      }
    }
    if (delivered === 0 && options.allowEmpty !== true) {
      throw new Error('群成员都不在线')
    }
    const meta = JSON.stringify({ source: 'private-group', groupId, nwtPayloadId: payloadId })
    return {
      message: this.recordOutgoing(
        conversation.id,
        text,
        msgId,
        delivered > 0 ? 'sent' : 'failed',
        meta
      ),
      delivered
    }
  }

  /** Agent 网关的业务入口；网关关闭时也可以安全调用。 */
  gatewayBridge(): GatewayBridge {
    if (this.gatewayBridgeInstance === null) {
      this.gatewayBridgeInstance = new AppServiceBridge({
        peers: () => this.repos.peers.list(),
        peer: (protocolId) => this.repos.peers.get(protocolId),
        groups: () => this.repos.groups.list(),
        group: (groupId) => this.repos.groups.get(groupId),
        members: (groupId) => this.repos.groups.members(groupId),
        sendPrivateText: (protocolId, text) => this.sendPrivateTextViaGateway(protocolId, text),
        sendGroupText: (groupId, text) => this.sendGroupTextViaGateway(groupId, text),
        sendPrivateImage: (protocolId, path, name, mimeType, reuseMessageId) =>
          this.sendPrivateImageViaGateway(protocolId, path, name, mimeType, reuseMessageId),
        sendGroupImage: (groupId, path, name, mimeType) =>
          this.sendGroupImageViaGateway(groupId, path, name, mimeType),
        recallMessage: (conversationId, messageId) => {
          // 网关消息不受 2 分钟窗口限制：agent 常在任务结束后才撤回占位消息
          this.recallMessage(conversationId, messageId, { skipWindow: true })
        },
        markRead: (conversationId, messageId) => {
          // 事件推给在线 Agent 后按已消费处理：私聊回执，群只清本机未读
          this.markRead(conversationId, messageId)
        },
        subscribe: (listener) => {
          this.gatewayListeners.add(listener)
          return () => {
            this.gatewayListeners.delete(listener)
          }
        }
      })
    }
    return this.gatewayBridgeInstance
  }

  private emitGateway(event: GatewayBridgeEvent): void {
    for (const listener of this.gatewayListeners) {
      try {
        listener(event)
      } catch (error) {
        // 网关异常不得影响正常收发
        logStartup(`网关事件处理失败：${(error as Error).message}`)
      }
    }
  }

  private gatewayResult(message: MessageInfo): GatewaySendResult {
    const status: GatewaySendResult['status'] =
      message.status === 'failed' ? 'failed' : message.status === 'queued' ? 'queued' : 'sent'
    return {
      imMessageId: message.id,
      nwtMsgId: message.remoteSeq,
      status,
      ...(status === 'failed' ? { reason: '发送失败' } : {})
    }
  }

  private sendPrivateTextViaGateway(protocolId: string, text: string): GatewaySendResult {
    const peer = this.repos.peers.get(protocolId)
    if (peer === null) throw new Error('联系人不存在')
    const conversation = this.repos.conversations.ensureDirect(
      peer.key,
      peer.alias || peer.name || peer.host
    )
    return this.gatewayResult(this.sendText({ conversationId: conversation.id, text }).message)
  }

  private sendGroupTextViaGateway(groupId: string, text: string): GatewaySendResult {
    const group = this.repos.groups.get(groupId)
    if (group === null) throw new Error('群不存在')
    const conversation = this.repos.conversations.ensureGroup(groupId, group.name || '群聊')
    const { message, delivered } = this.sendGroupText(conversation, text, { allowEmpty: true })
    return {
      imMessageId: message.id,
      nwtMsgId: message.remoteSeq,
      status: delivered > 0 ? 'sent' : 'failed',
      ...(delivered > 0 ? {} : { reason: '群成员都不在线' })
    }
  }

  private sendPrivateImageViaGateway(
    protocolId: string,
    path: string,
    name: string,
    mimeType: string,
    reuseMessageId?: number
  ): GatewaySendResult {
    // 图片卡片只带文件路径与 MIME 由内网通私有协议自己处理，这里仅保留接口形状
    void name
    void mimeType
    const peer = this.repos.peers.get(protocolId)
    if (peer === null) throw new Error('联系人不存在')
    const conversation = this.repos.conversations.ensureDirect(
      peer.key,
      peer.alias || peer.name || peer.host
    )
    const result = this.sendPrivateImages(conversation, peer.ip, peer.key, [path], false, '', {
      allowOffline: true,
      reuseMessageId
    })
    return {
      imMessageId: result.message.id,
      nwtMsgId: result.nwtMsgId,
      status: result.status
    }
  }

  private sendGroupImageViaGateway(
    groupId: string,
    path: string,
    name: string,
    mimeType: string
  ): GatewaySendResult {
    void name
    void mimeType
    const group = this.repos.groups.get(groupId)
    if (group === null) throw new Error('群不存在')
    const conversation = this.repos.conversations.ensureGroup(groupId, group.name || '群聊')
    const result = this.sendGroupImages(conversation, [path], false, '', { allowEmpty: true })
    return {
      imMessageId: result.message.id,
      nwtMsgId: result.message.remoteSeq,
      status: result.status,
      ...(result.status === 'failed' ? { reason: '群成员都不在线' } : {})
    }
  }

  /** 开启网关前保证有令牌；没有就生成并写回设置。 */
  private ensureRpcToken(): string {
    const rpc = this.settings.get().network.rpc
    if (rpc.token !== '') return rpc.token
    const token = createRpcToken()
    const next = this.settings.update({ network: { rpc: { ...rpc, token } } })
    this.lastRpc = next.network.rpc
    this.emit({ type: 'settings', settings: next })
    return token
  }

  private async startGateway(): Promise<void> {
    if (this.gateway !== null) return
    const rpc = this.settings.get().network.rpc
    const token = this.ensureRpcToken()
    const server = new GatewayServer({
      db: this.db,
      bridge: this.gatewayBridge(),
      dataDir: app.getPath('userData'),
      host: rpc.bindAddr,
      port: rpc.port,
      token,
      onLog: (message, detail) =>
        logStartup(`gateway: ${message}${detail === undefined ? '' : ' ' + JSON.stringify(detail)}`)
    })
    this.gateway = server
    try {
      const info = await server.start()
      this.gatewayError = ''
      logStartup(`网关已启动 ${info.url}`)
    } catch (error) {
      this.gatewayError = (error as Error).message
      this.gateway = null
      logStartup(`网关启动失败：${this.gatewayError}`)
      await server.stop().catch(() => undefined)
    }
  }

  private async stopGateway(): Promise<void> {
    const server = this.gateway
    this.gateway = null
    if (server === null) return
    try {
      await server.stop()
      logStartup('网关已停止')
    } catch (error) {
      this.gatewayError = (error as Error).message
      logStartup(`网关停止失败：${this.gatewayError}`)
    }
  }

  // 快速连续改设置时串行化启停，避免同一个端口被并发绑定
  private enqueueGateway(task: () => Promise<void>): Promise<void> {
    this.gatewayTask = this.gatewayTask.then(task).catch((error: unknown) => {
      this.gatewayError = error instanceof Error ? error.message : String(error)
      logStartup(`网关任务失败：${this.gatewayError}`)
    })
    return this.gatewayTask
  }

  /** 按当前设置重启网关：仅用于监听地址或端口变更后的手动重启。 */
  reloadGateway(): Promise<void> {
    return this.enqueueGateway(async () => {
      const rpc = this.settings.get().network.rpc
      const action = decideGatewayRestart(this.appliedRpc, rpc)
      if (action === 'start') {
        await this.startGateway()
      } else if (action === 'stop') {
        await this.stopGateway()
      } else if (action === 'restart') {
        await this.stopGateway()
        await this.startGateway()
      } else if (rpc.enabled && this.gateway === null) {
        await this.startGateway()
      }
      this.appliedRpc = rpc
      this.lastRpc = rpc
      logStartup(`网关已按设置重载（${rpc.enabled ? '启用' : '关闭'}）`)
    })
  }

  private gatewayPending(): boolean {
    return computeGatewayPending(this.appliedRpc, this.settings.get().network.rpc)
  }

  rotateRpcToken(): string {
    const rpc = this.settings.get().network.rpc
    const token = createRpcToken()
    const next = this.settings.update({ network: { rpc: { ...rpc, token } } })
    this.lastRpc = next.network.rpc
    this.emit({ type: 'settings', settings: next })
    this.gateway?.setToken(token)
    logStartup('网关令牌已重新生成')
    return token
  }

  gatewayStatus(): GatewayStatus {
    const rpc = this.settings.get().network.rpc
    const status = this.gateway?.status()
    return {
      enabled: rpc.enabled,
      running: status?.running ?? false,
      url: status?.url ?? '',
      bindAddr: rpc.bindAddr,
      port: status?.port ?? rpc.port,
      pending: this.gatewayPending(),
      lastError: this.gatewayError,
      clients: status?.clients ?? 0
    }
  }

  private recordOutgoing(
    conversationId: string,
    text: string,
    remoteSeq: number,
    status?: string,
    meta = '{}'
  ): MessageInfo {
    const message = this.repos.messages.insertOutgoing(
      conversationId,
      text,
      remoteSeq,
      'text',
      meta
    )
    if (status !== undefined) {
      this.repos.messages.setStatus(message.id, status)
    }
    const updated = this.repos.messages.getMessage(message.id)
    if (updated === null) {
      throw new Error('消息写入后无法读取')
    }
    this.repos.conversations.touch(conversationId, updated.createdAt, 0)
    this.emit({ type: 'message', message: updated })
    this.emitConversation(conversationId)
    return updated
  }

  // 私有通道的消息号与文件号同一形式：秒级时间戳后接三位自增序号
  private allocatePrivateSeq(): number {
    this.privateSeq = (this.privateSeq + 1) % 1000
    return nextPrivateSeq(Date.now(), this.privateSeq)
  }

  private trackPrivateSend(ip: string, conversationId: string, msgId: number): void {
    this.privateOutstanding.set(msgId, { ip, conversationId, msgId, sentAt: Date.now() })
    if (this.privateSweep === null) {
      this.privateSweep = setInterval(() => this.expirePrivateSends(), PRIVATE_SEND_SWEEP_MS)
    }
  }

  private expirePrivateSends(): void {
    for (const entry of outstandingToFail(
      this.privateOutstanding.values(),
      Date.now(),
      PRIVATE_SEND_TIMEOUT_MS
    )) {
      this.failPrivateSend(entry)
    }
    if (this.privateOutstanding.size === 0) {
      this.stopPrivateSweep()
    }
  }

  private stopPrivateSweep(): void {
    if (this.privateSweep !== null) {
      clearInterval(this.privateSweep)
      this.privateSweep = null
    }
  }

  // 交给 ENet 之后不再回落到其他通道：消息已经是“发不出去”的状态，交给用户决定是否重试
  private failPrivateSend(entry: OutstandingPrivateSend): void {
    this.privateOutstanding.delete(entry.msgId)
    this.updatePrivateMessageStatus(entry.conversationId, entry.msgId, 'failed')
    this.emitGateway({
      kind: 'failed',
      conversationId: entry.conversationId,
      nwtMsgId: entry.msgId,
      reason: '发送失败'
    })
  }

  private handlePrivateSendFailed(ip: string, msgId: number): void {
    const entry = this.privateOutstanding.get(msgId)
    if (entry !== undefined) {
      this.failPrivateSend(entry)
      return
    }
    const peerKey = this.registry.peerKeyForIp(ip)
    if (peerKey === null) {
      logStartup(`私有消息 ${msgId} 发送失败：没有对应的联系人（${ip}）`)
      return
    }
    const conversationId = directConversationId(peerKey)
    this.updatePrivateMessageStatus(conversationId, msgId, 'failed')
    this.emitGateway({ kind: 'failed', conversationId, nwtMsgId: msgId, reason: '发送失败' })
  }

  markRead(conversationId: string, messageId: number): void {
    this.sendPrivateReceipts(conversationId, messageId)
    this.repos.conversations.markRead(conversationId, messageId)
    this.emitConversation(conversationId)
    this.notifications.setUnread(this.unreadTotal())
  }

  // 一键已读要取所有有未读的会话
  unreadConversationCount(): number {
    return this.repos.conversations.unreadIds().length
  }

  // 一键已读：每个会话都走 markRead（复用回执去重与事件广播），再清通知弹窗
  markAllRead(): void {
    for (const id of this.repos.conversations.unreadIds()) {
      const latest = this.repos.messages.latestId(id)
      if (latest === null) continue
      this.markRead(id, latest)
    }
    this.notifications.setUnread(this.unreadTotal())
    this.notifications.clearToasts()
  }

  // 已读回执只对私有会话发送，且每条消息只发一次
  private sendPrivateReceipts(conversationId: string, messageId: number): void {
    const privateService = this.privateService
    if (privateService === null) {
      return
    }
    const conversation = this.repos.conversations.get(conversationId)
    if (conversation === null || conversation.peerKey === null) {
      return
    }
    const peer = this.repos.peers.get(conversation.peerKey)
    if (peer === null || !privateService.isReady(peer.ip)) {
      return
    }
    for (const row of receiptsToSend(
      this.repos.messages.listPrivateIncoming(conversationId),
      messageId,
      this.privateReceipts
    )) {
      const request = receiptRequestOf(row.meta)
      let sent = false
      if (request === 'legacy') {
        sent = privateService.sendReceipt(peer.ip, row.remoteSeq)
      } else if (request === 'modern') {
        sent = privateService.sendReadReceipt(
          peer.ip,
          this.allocatePrivateSeq(),
          row.text,
          createPayloadId()
        )
      }
      if (sent) this.privateReceipts.add(row.id)
    }
  }

  saveDraft(conversationId: string, draft: string): void {
    this.repos.conversations.saveDraft(conversationId, draft)
  }

  // 锁屏状态进入通知策略：锁屏时即使窗口有焦点也照常通知
  setScreenLocked(locked: boolean): void {
    this.notifications.setLocked(locked)
  }

  // 窗口焦点变化：聚焦时清通知弹窗并重算闪烁，失焦只重算闪烁
  onWindowFocus(): void {
    this.notifications.onWindowFocus()
  }

  onWindowBlur(): void {
    this.notifications.refresh()
  }

  // 通知弹窗的清除入口：点击跳转与一键已读
  clearToasts(): void {
    this.notifications.clearToasts()
  }

  setPinned(conversationId: string, pinned: boolean): void {
    if (this.repos.conversations.get(conversationId) === null) {
      throw new Error('会话不存在')
    }
    this.repos.conversations.setPinned(conversationId, pinned)
    this.emitConversation(conversationId)
  }

  refreshPeers(): void {
    debugLog('presence', '手动刷新联系人', {
      peers: this.repos.peers.list().map((peer) => ({ key: peer.key, ip: peer.ip }))
    })
    const service = this.privateService
    const peers = this.repos.peers.list()
    service?.refresh(peers.map((peer) => ({ ip: peer.ip, port: service.peerPort(peer.ip) })))
    // 已就绪会话再主动探活一次，刷新窗口内没有回包的按离线处理
    for (const peer of peers) {
      if (peer.ip !== '') service?.probe(peer.ip)
    }
    this.startPresenceSync()
    this.reconcileConversations()
    this.syncPeerMacs()
    this.scheduleMacSync(2000)
    this.handlePeers(this.registry.getPeers())
  }

  // 刷新后 8 秒内持续收集通告与探活回包；窗口结束再统一结算在线状态
  private startPresenceSync(): void {
    if (this.presenceSyncTimer !== null) clearTimeout(this.presenceSyncTimer)
    const startedAt = Date.now()
    this.presenceSyncTimer = setTimeout(() => {
      this.presenceSyncTimer = null
      this.finishPresenceSync(startedAt)
    }, PRESENCE_SYNC_MS)
    this.presenceSyncTimer.unref()
  }

  // 只有刷新窗口内有通告或有任何入站回包的联系人才算在线；陈旧会话顺手重建
  private finishPresenceSync(startedAt: number): void {
    const service = this.privateService
    if (service === null) return
    let changed = false
    for (const peer of this.repos.peers.list()) {
      const ip = peer.ip
      if (ip === '') continue
      const responded = service.lastInboundAt(ip) >= startedAt
      const discovered = (this.discoveredAt.get(ip) ?? 0) >= startedAt
      if (service.isReady(ip) && !responded) {
        // 会话状态还挂着，但刷新窗口内一个回包都没有：按陈旧会话重建
        service.dropPeer(ip, false)
        service.ensureSession(ip)
        debugLog('presence', '刷新重建陈旧会话', { ip })
      }
      if (!responded && !discovered) {
        if (peer.online) changed = true
        this.registry.markPrivatePeerOffline(ip)
      }
    }
    if (changed) logStartup('刷新联系人：同步窗口内未响应的联系人已标记离线')
    this.handlePeers(this.registry.getPeers())
  }

  // 把离线联系人并入在线联系人；在线联系人不能作为来源
  mergePeers(targetKey: string, originKeys: string[]): PeerMergeResult {
    debugLog('contacts', '手动合并联系人', { targetKey, originKeys })
    const targetPeer = this.repos.peers.get(targetKey)
    if (targetPeer === null) {
      throw new Error('目标联系人不存在')
    }
    if (!this.peerIsOnline(targetKey)) {
      throw new Error('只能把离线联系人合并到在线联系人')
    }
    const sources = [...new Set(originKeys)].filter((key) => key !== '')
    if (sources.length === 0) throw new Error('请选择要并入的联系人')
    if (sources.includes(targetKey)) throw new Error('来源不能包含目标联系人')
    for (const key of sources) {
      if (this.peerIsOnline(key)) {
        throw new Error('在线联系人不能作为合并来源')
      }
    }
    // 会话断开后行会被删掉，先把地址记下来
    const sourceIps = sources
      .map((key) => this.repos.peers.get(key)?.ip ?? '')
      .filter((ip) => ip !== '')
    const result = mergePeerRecords(this.db, targetKey, sources)
    for (const origin of sources) {
      this.registry.forget(origin)
    }
    // 来源即使没被判定为在线，也可能残留旧会话；主动断开避免刷新时占用连接。
    // 与目标同地址的来源共用目标会话，不能断开
    for (const ip of sourceIps) {
      if (ip === targetPeer.ip) continue
      this.privateService?.dropPeer(ip, true)
      this.discoveredAt.delete(ip)
    }
    logStartup(
      `合并联系人 目标=${targetKey} 来源=${sources.join(',')} 消息=${result.messages} 跳过=${result.skipped}`
    )
    this.emit({ type: 'peers', peers: this.peerList() })
    const conversation = this.repos.conversations.get(directConversationId(targetKey))
    if (conversation !== null) {
      this.emit({ type: 'conversation', conversation })
    }
    for (const origin of sources) {
      this.emit({ type: 'conversation-removed', conversationId: directConversationId(origin) })
    }
    return result
  }

  setAlias(peerKey: string, alias: string): void {
    this.repos.peers.setAlias(peerKey, alias)
    const conversationId = directConversationId(peerKey)
    const peer = this.repos.peers.get(peerKey)
    if (peer !== null) {
      this.repos.conversations.setTitle(
        conversationId,
        alias.trim() === '' ? peer.name || peer.user || peer.ip : alias
      )
      this.emitConversation(conversationId)
    }
    this.emit({ type: 'peers', peers: this.peerList() })
  }

  // 建群：群号由本机生成，群主是本机的私有用户号，成员表整份推给每个成员
  createGroup(name: string, memberUserIds: string[]): GroupInfo {
    const title = name.trim()
    if (title === '') throw new Error('群名称不能为空')
    const service = this.privateService
    if (service === null) throw new Error('内网通私有会话未就绪')
    const selfId = privateUserId(this.settings.get())
    const targets = this.resolveGroupTargets(service, memberUserIds, selfId)
    if (targets.length === 0) throw new Error('至少选择一个在线的成员')
    const members: PrivateGroupMember[] = [
      { userId: selfId, name: this.settings.get().identity.displayName },
      ...targets.map((target) => ({ userId: target.userId, name: target.name }))
    ]
    const groupId = randomBytes(16).toString('hex')
    const info: PrivateGroupInfo = {
      id: groupId,
      name: title,
      master: selfId,
      topic: '',
      announcement: '',
      infoVersion: 1,
      userVersion: 1,
      allowOtherAdd: 0,
      photoMd5: ''
    }
    for (const target of targets) {
      service.sendGroupPushUser(target.ip, info, members)
    }
    this.storeGroup(info, members)
    const conversation = this.repos.conversations.ensureGroup(groupId, title)
    this.repos.conversations.setTitle(conversation.id, title)
    this.emitConversation(conversation.id)
    this.emitGroup(groupId)
    logStartup(`私有群新建 ${title} 群号=${groupId} 成员=${members.length}`)
    return this.groupInfoOf(groupId)
  }

  // 拉人：成员表整份重推，版本号加一
  inviteToGroup(groupId: string, memberUserIds: string[]): void {
    const service = this.privateService
    if (service === null) throw new Error('内网通私有会话未就绪')
    const group = this.requireGroup(groupId)
    const selfId = privateUserId(this.settings.get())
    if (group.master !== selfId) {
      throw new Error('只有群主可以邀请成员')
    }
    const members = this.repos.groups.members(groupId)
    const known = new Set(members.map((member) => member.userId))
    const candidates = memberUserIds.filter((userId) => !known.has(userId))
    const targets = this.resolveGroupTargets(service, candidates, selfId)
    if (targets.length === 0) throw new Error('成员已经在群里或不在线')
    for (const target of targets) {
      members.push({ userId: target.userId, name: target.name })
    }
    const info = this.privateInfoOf(group)
    info.userVersion += 1
    for (const member of members) {
      if (member.userId === selfId) continue
      const ip = service.peerIpByUserId(member.userId)
      if (ip === null) continue
      service.sendGroupPushUser(ip, info, members)
    }
    this.storeGroup(info, members)
    this.repos.conversations.ensureGroup(groupId, group.name || '群聊')
    this.recordSystemNotices(
      groupConversationId(groupId),
      targets.map((target) => memberJoinNotice(target))
    )
    this.emitGroup(groupId)
    this.emitConversation(groupConversationId(groupId))
    logStartup(`私有群拉人 群号=${groupId} 新增=${targets.length}`)
  }

  // 踢人：被踢的人收到 3010，剩下的成员收到新的成员表
  kickFromGroup(groupId: string, userId: string): void {
    const service = this.privateService
    if (service === null) throw new Error('内网通私有会话未就绪')
    const group = this.requireGroup(groupId)
    const selfId = privateUserId(this.settings.get())
    if (group.master !== selfId) throw new Error('只有群主可以移出成员')
    if (userId === selfId) throw new Error('不能把自己移出群')
    const targetIp = service.peerIpByUserId(userId)
    if (targetIp === null || !service.isReady(targetIp)) throw new Error('该成员不在线')
    const previous = this.repos.groups.members(groupId)
    const removed = previous.find((member) => member.userId === userId)
    const members = previous.filter((member) => member.userId !== userId)
    const info = this.privateInfoOf(group)
    info.userVersion += 1
    service.sendGroupKick(targetIp, groupId)
    for (const member of members) {
      if (member.userId === selfId) continue
      const ip = service.peerIpByUserId(member.userId)
      if (ip === null) continue
      service.sendGroupPushUser(ip, info, members)
    }
    this.storeGroup(info, members)
    if (removed !== undefined) {
      this.repos.conversations.ensureGroup(groupId, group.name || '群聊')
      this.recordSystemNotices(groupConversationId(groupId), [memberKickNotice(removed)])
    }
    this.emitGroup(groupId)
    this.emitConversation(groupConversationId(groupId))
    logStartup(`私有群移出成员 群号=${groupId} 用户=${userId}`)
  }

  // 群发：把待发区的内容复制到每个接收人的会话，再走常规的富文本与附件发送
  async batchSend(request: {
    batchId: string
    peerKeys: string[]
    parts: RichPart[]
  }): Promise<BatchSendResult> {
    const batch = this.staged.list(request.batchId)
    const parts = request.parts
    const text = parts
      .filter((part) => part.kind === 'text')
      .map((part) => part.text)
      .join('')
      .trim()
    if (text === '' && !parts.some((part) => part.kind === 'image') && batch.length === 0) {
      throw new Error('请先输入内容或添加附件')
    }
    const keys = [...new Set(request.peerKeys)]
    if (keys.length === 0) {
      throw new Error('请选择接收人')
    }
    const indexOf = new Map(batch.map((item, index) => [item.id, index]))
    const sources: StagedSource[] = batch.map((item) => {
      const file = this.staged.file(item.id)
      return {
        path: item.path,
        name: item.name,
        size: item.size,
        kind: item.kind,
        temporary: file?.temporary ?? false,
        ...(item.sticker === true ? { sticker: true } : {})
      }
    })
    let on = 0
    let queued = 0
    for (const key of keys) {
      const peer = this.repos.peers.get(key)
      if (peer === null) continue
      const conversation = this.repos.conversations.ensureDirect(
        key,
        peer.alias.trim() || peer.name || peer.user || key
      )
      const online =
        peer.online && this.privateService !== null && this.privateService.isReady(peer.ip)
      if (!online) {
        // 离线的只排队文字，附件等对方上线后再单独发
        if (text !== '') {
          this.sendText({ conversationId: conversation.id, text })
          queued += 1
        }
        continue
      }
      const copied = sources.length > 0 ? this.staged.add(conversation.id, sources) : []
      const mapped: RichPart[] = []
      for (const part of parts) {
        if (part.kind === 'text') {
          mapped.push(part)
          continue
        }
        const index = indexOf.get(part.stagedId)
        if (index === undefined) continue
        const target = copied[index]
        if (target !== undefined) mapped.push({ kind: 'image', stagedId: target.id })
      }
      if (mapped.length > 0) {
        this.sendRich(conversation.id, mapped)
      }
      if (batch.some((item) => item.kind !== 'image')) {
        await this.sendStaged(conversation.id)
      }
      on += 1
    }
    for (const item of batch) {
      this.staged.take(request.batchId, item.id)
    }
    this.emitStaged(request.batchId)
    if (on === 0 && queued === 0) {
      throw new Error('所选联系人都离线，附件无法发送')
    }
    logStartup(`群发 在线投递 ${on} 人，排队 ${queued} 人，附件 ${batch.length} 个`)
    return { on, queued }
  }

  // 从本机删除联系人：会话、消息、文件任务与头像记录一起清掉；
  // 在线联系人下次广播会被重新发现，这是预期行为
  deleteContact(peerKey: string): void {
    const peer = this.repos.peers.get(peerKey)
    if (peer === null) {
      throw new Error('联系人不存在')
    }
    debugLog('contacts', '删除联系人', {
      key: peerKey,
      ip: peer.ip,
      user: peer.user,
      online: this.peerIsOnline(peerKey)
    })
    // 同一个联系人可能留下按地址、按用户号命名的多条会话，一并删掉
    const identities = new Set(
      [peerKey, peer.key, peer.user, peer.ip].filter((value) => value !== '')
    )
    for (const conversation of this.repos.conversations.list()) {
      if (conversation.kind !== 'direct' || conversation.peerKey === null) continue
      if (!identities.has(conversation.peerKey)) continue
      this.repos.conversations.remove(conversation.id)
      this.emit({ type: 'conversation-removed', conversationId: conversation.id })
    }
    this.repos.peers.remove(peerKey)
    this.registry.forget(peerKey)
    // 会话不断开的话，刷新时不会再握手，联系人好像永远回不来
    if (peer.ip !== '') {
      this.privateService?.dropPeer(peer.ip, true)
      this.discoveredAt.delete(peer.ip)
    }
    this.emit({ type: 'peers', peers: this.peerList() })
    logStartup(`删除联系人 ${peerKey}`)
  }

  // 从本机删除群：群主发解散、成员发退群，能通知到的对端都会收到，
  // 0 个成员或全部离线的群直接本地删除
  deleteGroup(groupId: string): void {
    const group = this.repos.groups.get(groupId)
    if (group === null) {
      // 只剩会话没有群资料的遗留群，也允许从本机删掉
      this.removeGroupLocally(groupId, '删除')
      return
    }
    const selfId = privateUserId(this.settings.get())
    const service = this.privateService
    for (const member of this.repos.groups.members(groupId)) {
      if (member.userId === selfId) continue
      const ip = service?.peerIpByUserId(member.userId) ?? null
      if (ip === null) continue
      if (group.master === selfId) {
        service?.sendGroupDismiss(ip, groupId)
      } else {
        service?.sendGroupExit(ip, groupId)
      }
    }
    this.removeGroupLocally(groupId, '删除')
  }

  // 退群：本机不是群主时才允许，其余成员收到 3009
  leaveGroup(groupId: string): void {
    const service = this.privateService
    const group = this.requireGroup(groupId)
    const selfId = privateUserId(this.settings.get())
    if (group.master === selfId) throw new Error('群主不能退群，请改为解散群')
    const members = this.repos.groups.members(groupId)
    for (const member of members) {
      if (member.userId === selfId) continue
      const ip = service?.peerIpByUserId(member.userId) ?? null
      if (ip === null) continue
      service?.sendGroupExit(ip, groupId)
    }
    this.removeGroupLocally(groupId, '退群')
  }

  // 解散：群主把 3008 发给其余成员，然后本地删掉整个群
  dismissGroup(groupId: string): void {
    const service = this.privateService
    const group = this.requireGroup(groupId)
    const selfId = privateUserId(this.settings.get())
    if (group.master !== selfId) throw new Error('只有群主可以解散群')
    const members = this.repos.groups.members(groupId)
    for (const member of members) {
      if (member.userId === selfId) continue
      const ip = service?.peerIpByUserId(member.userId) ?? null
      if (ip === null) continue
      service?.sendGroupDismiss(ip, groupId)
    }
    this.removeGroupLocally(groupId, '解散')
  }

  // 群成员只能是在线的私有对端；离线的人收不到 3003
  private resolveGroupTargets(
    service: PrivateService,
    memberUserIds: string[],
    selfId: string
  ): Array<{ ip: string; userId: string; name: string }> {
    const targets: Array<{ ip: string; userId: string; name: string }> = []
    for (const userId of new Set(memberUserIds)) {
      if (userId === '' || userId === selfId) continue
      const ip = service.peerIpByUserId(userId)
      if (ip === null || !service.isReady(ip)) {
        throw new Error('成员不在线')
      }
      targets.push({ ip, userId, name: this.peerNameByUserId(userId) })
    }
    return targets
  }

  private peerNameByUserId(userId: string): string {
    const ip = this.privateService?.peerIpByUserId(userId) ?? null
    if (ip === null) return userId.slice(0, 8)
    const peer = this.peerForIp(ip)
    return peer.name || ip
  }

  private requireGroup(groupId: string): QGroupInfo {
    const group = this.repos.groups.get(groupId)
    if (group === null) throw new Error('群不存在')
    return group
  }

  private privateInfoOf(group: {
    id: string
    name: string
    master: string
    topic: string
    announcement: string
    infoVersion: number
    userVersion: number
    allowOtherAdd: number
    photoMd5: string
  }): PrivateGroupInfo {
    return {
      id: group.id,
      name: group.name,
      master: group.master,
      topic: group.topic,
      announcement: group.announcement,
      infoVersion: group.infoVersion,
      userVersion: group.userVersion,
      allowOtherAdd: group.allowOtherAdd,
      photoMd5: group.photoMd5
    }
  }

  private storeGroup(info: PrivateGroupInfo, members: PrivateGroupMember[]): void {
    this.repos.groups.upsert({ ...info, updatedAt: Date.now() })
    this.repos.groups.replaceMembers(info.id, members)
  }

  private groupInfoOf(groupId: string): GroupInfo {
    const group = this.repos.groups.get(groupId)
    const members = this.repos.groups.members(groupId)
    const list: GroupMemberInfo[] = members.map((member) => ({
      userId: member.userId,
      name: member.name
    }))
    if (group === null) {
      return {
        id: groupId,
        name: '群聊',
        master: '',
        topic: '',
        announcement: '',
        infoVersion: 0,
        userVersion: 0,
        members: list,
        photoMd5: ''
      }
    }
    return {
      id: group.id,
      name: group.name,
      master: group.master,
      topic: group.topic,
      announcement: group.announcement,
      infoVersion: group.infoVersion,
      userVersion: group.userVersion,
      members: list,
      photoMd5: this.avatars.has(group.photoMd5) ? group.photoMd5 : ''
    }
  }

  private emitGroup(groupId: string): void {
    this.emit({ type: 'group', group: this.groupInfoOf(groupId) })
  }

  private removeGroupLocally(groupId: string, reason: string): void {
    const conversationId = groupConversationId(groupId)
    const group = this.repos.groups.get(groupId)
    logStartup(`私有群${reason} 群号=${groupId} 群=${group?.name ?? ''}`)
    for (const session of [...this.groupFileTransfers.values()]) {
      if (session.groupId !== groupId) continue
      this.groupFileTransfers.delete(session.fileId)
      if (session.shareId !== '') this.groupShares.delete(session.shareId)
      this.privateImagePushes.delete(session.fileId)
      this.clearGroupFileProgress(session.fileId)
      this.privateFiles?.forget(session.fileId)
    }
    this.repos.groups.remove(groupId)
    this.repos.conversations.remove(conversationId)
    this.emit({ type: 'conversation-removed', conversationId })
  }

  listFiles(conversationId?: string): AppSnapshot['files'] {
    return this.repos.files.list(conversationId)
  }

  listFavorites(): FavoriteSticker[] {
    return this.favorites.list()
  }

  addFavorite(fileId: string): FavoriteSticker {
    const task = this.repos.files.get(fileId)
    if (task === null || task.path === '') {
      throw new Error('图片尚未接收完成')
    }
    return this.favorites.add(task.path)
  }

  removeFavorite(id: string): void {
    this.favorites.remove(id)
  }

  // 富文本发送：按输入框里的顺序把文字和待发区图片合成一条消息
  sendRich(conversationId: string, parts: RichPart[]): void {
    const conversation = this.repos.conversations.get(conversationId)
    if (conversation === null) throw new Error('会话不存在')
    debugLog('message', '发送富文本', {
      conversationId,
      parts: parts.length,
      textLength: parts
        .filter((part) => part.kind === 'text')
        .reduce((total, part) => total + part.text.length, 0),
      images: parts.filter((part) => part.kind === 'image').length
    })
    const isGroup = conversation.kind === 'group'
    const hasImage = parts.some((part) => part.kind === 'image')
    if (isGroup && hasImage) {
      const readyImage = parts.some((part) => {
        if (part.kind !== 'image') return false
        const staged = this.staged.file(part.stagedId)
        return staged !== undefined && existsSync(staged.path)
      })
      if (readyImage) {
        this.sendGroupImages(conversation, [], false, '', { parts })
        return
      }
      const text = parts
        .filter((part) => part.kind === 'text')
        .map((part) => part.text)
        .join('')
      if (text.trim() !== '') this.sendText({ conversationId, text })
      return
    }
    if (!isGroup) {
      if (conversation.peerKey === null) throw new Error('联系人不存在')
      const peer = this.repos.peers.get(conversation.peerKey)
      if (peer === null) throw new Error('联系人不存在')
      const ready =
        peer.online && this.privateService !== null && this.privateService.isReady(peer.ip)
      if (!ready) {
        // 纯文字照常排队；带图片时整条消息按图片消息排队，等会话就绪后补发
        const text = parts
          .filter((part) => part.kind === 'text')
          .map((part) => part.text)
          .join('')
        if (hasImage) {
          const staged = parts
            .filter((part) => part.kind === 'image')
            .map((part) => this.staged.file(part.stagedId))
            .filter((item): item is StagedFile => item !== undefined && existsSync(item.path))
          if (staged.length > 0) {
            this.sendPrivateImages(
              conversation,
              peer.ip,
              peer.key,
              staged.map((item) => item.path),
              staged.every((item) => item.sticker === true),
              text,
              { allowOffline: true }
            )
            return
          }
        }
        if (text.trim() !== '') this.sendText({ conversationId, text })
        return
      }
    }
    const service = this.privateService
    const transfer = this.privateFiles
    if (service === null || transfer === null) throw new Error('内网通私有文件通道未启动')
    const groupId = isGroup && conversation.id.startsWith('group:') ? conversation.id.slice(6) : ''
    const targets: Array<{ ip: string; key: string }> = []
    if (isGroup) {
      const selfId = privateUserId(this.settings.get())
      for (const member of this.repos.groups.members(groupId)) {
        if (member.userId === selfId) continue
        const ip = service.peerIpByUserId(member.userId)
        if (ip !== null && service.isReady(ip)) targets.push({ ip, key: '' })
      }
      if (targets.length === 0) throw new Error('群成员都不在线')
    } else {
      if (conversation.peerKey === null) throw new Error('会话不存在')
      const peer = this.repos.peers.get(conversation.peerKey)
      if (peer === null) throw new Error('联系人不在线')
      if (!service.isReady(peer.ip)) throw new Error('内网通私有会话未就绪')
      targets.push({ ip: peer.ip, key: peer.key })
    }
    const seq = this.nextPrivateMessageId()
    const nodes: PrivateCardNode[] = []
    const segments: Array<{ kind: 'text'; text: string } | { kind: 'image'; value: string }> = []
    const tasks: FileTaskInfo[] = []
    const usedStaged: string[] = []
    const textParts: string[] = []
    let allStickers = true
    let imageCount = 0
    for (const part of parts) {
      if (part.kind === 'text') {
        if (part.text === '') continue
        nodes.push({ kind: 'text', text: part.text })
        segments.push({ kind: 'text', text: part.text })
        textParts.push(part.text)
        continue
      }
      const staged = this.staged.file(part.stagedId)
      if (staged === undefined || !existsSync(staged.path)) continue
      const stats = statSync(staged.path)
      if (!stats.isFile()) continue
      const fileId = this.nextFileId()
      const value = `${fileId}|${fileMd5(staged.path)}`
      transfer.registerOutgoing({ fileId, path: staged.path, size: stats.size, window: value })
      const fileTaskId = `pf${fileId}`
      const pushes = targets.map((target) => ({
        ip: target.ip,
        taskId: this.nextPrivateTaskId(target.ip)
      }))
      this.privateImagePushes.set(fileId, pushes)
      this.privateFileTasks.set(fileId, {
        fileTaskId,
        direction: 'out',
        taskId: pushes[0]?.taskId ?? '',
        ip: pushes[0]?.ip ?? ''
      })
      const now = Date.now()
      tasks.push({
        id: fileTaskId,
        messageId: 0,
        conversationId,
        peerKey: conversation.peerKey ?? undefined,
        direction: 'out',
        name: basename(staged.path),
        size: stats.size,
        mtime: Math.floor(stats.mtimeMs / 1000),
        fileId: String(fileId),
        packetId: 0,
        path: staged.path,
        state: 'waiting',
        received: 0,
        error: '',
        createdAt: now,
        updatedAt: now
      })
      nodes.push({ kind: 'image', value })
      segments.push({ kind: 'image', value })
      usedStaged.push(part.stagedId)
      imageCount += 1
      if (staged.sticker !== true) allStickers = false
    }
    if (imageCount === 0) {
      // 没有图片时退化成普通文字消息
      const text = textParts.join('')
      if (text !== '') this.sendText({ conversationId, text })
      return
    }
    const message = this.repos.messages.insertOutgoing(
      conversation.id,
      textParts.join('') === '' ? '[图片]' : textParts.join(''),
      seq,
      'text',
      JSON.stringify({
        source: 'private-image',
        files: tasks.map((task) => task.id),
        segments,
        ...(isGroup ? { groupId } : {}),
        ...(allStickers ? { sticker: true } : {})
      })
    )
    for (const task of tasks) {
      task.messageId = message.id
      this.fileLinks.set(task.id, { conversationId, messageId: message.id })
      this.repos.files.upsert(task)
      if (isGroup) {
        this.emit({ type: 'file', file: task })
      } else {
        this.handleFileUpdate(task)
      }
    }
    this.repos.messages.setStatus(message.id, 'sent')
    this.repos.conversations.touch(conversation.id, message.createdAt, 0)
    if (isGroup) {
      for (const target of targets) {
        service.sendGroupRichCard(target.ip, groupId, message.id, nodes)
      }
    } else {
      service.sendRichCard(targets[0].ip, message.id, nodes)
    }
    this.emit({ type: 'message', message: { ...message, status: 'sent' } })
    this.emitConversation(conversation.id)
    for (const id of usedStaged) {
      this.staged.take(conversationId, id)
    }
    if (usedStaged.length > 0) this.emitStaged(conversationId)
    logStartup(`富文本消息已发：${imageCount} 张图片，文字 ${textParts.join('').length} 字`)
  }
  // 收藏的图片按原图发送，气泡里按普通图片的尺寸显示，不套表情的小尺寸限制
  stageFavorite(conversationId: string, id: string): StagedAttachment[] {
    const path = this.favorites.filePath(id)
    if (path === null) throw new Error('收藏的表情已被删除')
    return this.addStaged(conversationId, [
      {
        path,
        name: basename(path),
        size: statSync(path).size,
        kind: 'image',
        temporary: false
      }
    ])
  }

  emotionPath(id: string): string | null {
    return this.favorites.filePath(id)
  }

  // 渲染进程读图片用：只暴露已经落盘的文件
  filePath(id: string): string | null {
    const task = this.repos.files.get(id)
    if (task === null || task.path === '' || !existsSync(task.path)) {
      return null
    }
    return task.path
  }

  rejectFile(id: string): void {
    const incoming = this.privateIncomingFiles.get(id)
    if (incoming === undefined) {
      throw new Error('文件任务不存在')
    }
    // 通知发送方停止，避免它一直停在等待状态
    this.privateService?.sendOperateRecvFile(incoming.ip, incoming.taskId, 1)
    this.privateIncomingFiles.delete(id)
    this.privateFileTasks.delete(incoming.fileId)
    this.updatePrivateFileTask(id, 'rejected', 0, '')
  }

  // 主动停止文件收发：断开连接并清理任务；接收方删除半成品文件
  cancelFile(id: string, options: { notifyPeer?: boolean; peerStopped?: boolean } = {}): void {
    const task = this.repos.files.get(id)
    if (task === null) throw new Error('文件任务不存在')
    if (
      task.state === 'done' ||
      task.state === 'canceled' ||
      task.state === 'rejected' ||
      task.state === 'failed'
    ) {
      return
    }
    const fileId = Number(task.fileId)
    const entry = this.privateFileTasks.get(fileId)
    if (entry !== undefined && options.notifyPeer !== false) {
      if (task.direction === 'in') {
        this.privateService?.sendOperateRecvFile(entry.ip, entry.taskId, 1)
      } else {
        this.privateService?.sendOperateSendFile(entry.ip, entry.taskId, 1)
      }
    }
    this.privateIncomingFiles.delete(id)
    this.privateFileTasks.delete(fileId)
    this.privateImagePushes.delete(fileId)
    this.privateFiles?.cancel(fileId)
    this.updatePrivateFileTask(
      id,
      'canceled',
      task.received,
      options.peerStopped ? '对方已停止' : ''
    )
    logStartup(`文件任务 ${id} 已停止（${task.direction === 'in' ? '接收' : '发送'}）`)
  }

  acceptFile(id: string): void {
    const incoming = this.privateIncomingFiles.get(id)
    if (incoming === undefined) {
      throw new Error('文件任务不存在')
    }
    this.acceptPrivateFile(incoming)
  }

  private acceptPrivateFile(incoming: PrivateIncomingFile): void {
    const transfer = this.privateFiles
    if (transfer === null) {
      this.updatePrivateFileTask(incoming.fileTaskId, 'failed', 0, '私有文件通道未启动')
      return
    }
    incoming.accepted = true
    this.updatePrivateFileTask(incoming.fileTaskId, 'transferring', 0, '')
    const peerTaskId = Number.parseInt(incoming.taskId, 10)
    transfer.registerIncoming({
      fileId: incoming.fileId,
      name: incoming.name,
      size: incoming.size,
      savePath: incoming.savePath,
      saveDir: incoming.saveDir,
      // 内网通反向推送的窗口帧里是对端任务号，用它把连接对到正确的任务
      peerTaskId: Number.isFinite(peerTaskId) && peerTaskId > 0 ? peerTaskId : undefined
    })
    const service = this.privateService
    // 先请对端反过来连（真实客户端在直连不通时就是这个走法），2 秒没有进展再直连兜底
    if (service !== null && service.peerReversePort(incoming.ip) > 0) {
      const extraPort = service.peerFilePort(incoming.ip)
      // 对端反向连接时用的是它自己的文件端口号，先补开同号监听再请它连
      void transfer.listenExtra(extraPort).finally(() => {
        service.sendReverseFileReq(incoming.ip, incoming.taskId)
      })
    }
    service?.sendOperateRecvFile(incoming.ip, incoming.taskId, 2)
    setTimeout(() => {
      const current = this.privateIncomingFiles.get(incoming.fileTaskId)
      if (current === undefined || current.started) return
      const task = this.repos.files.get(incoming.fileTaskId)
      if (task !== null && task.received > 0) return
      this.startPrivateReceive(incoming)
    }, 2500)
  }

  private startPrivateReceive(incoming: PrivateIncomingFile): void {
    if (incoming.started) return
    incoming.started = true
    const transfer = this.privateFiles
    const service = this.privateService
    if (transfer === null || service === null) {
      this.updatePrivateFileTask(incoming.fileTaskId, 'failed', 0, '私有文件通道未启动')
      return
    }
    const peerPort = service.peerFilePort(incoming.ip)
    if (peerPort <= 0) {
      this.updatePrivateFileTask(incoming.fileTaskId, 'failed', 0, '对端没有公布文件通道端口')
      return
    }
    const peerTaskNumber = Number.parseInt(incoming.taskId, 10)
    transfer.registerIncoming({
      fileId: incoming.fileId,
      name: incoming.name,
      size: incoming.size,
      savePath: incoming.savePath,
      saveDir: incoming.saveDir,
      peerTaskId: Number.isFinite(peerTaskNumber) && peerTaskNumber > 0 ? peerTaskNumber : undefined
    })
    void transfer
      .receive(incoming.ip, peerPort, incoming.fileId, incoming.peerUserId)
      .catch((error: unknown) => {
        logStartup(
          'private file receive failed: ' + (error instanceof Error ? error.message : String(error))
        )
      })
  }

  // 「文件」按钮只把文件放进待发区，点发送时才开始传输
  async pickStaged(conversationId: string): Promise<StagedAttachment[]> {
    const conversation = this.stagingConversation(conversationId)
    if (conversation !== null && conversation.kind === 'group') {
      throw new Error('群聊暂时只支持粘贴图片')
    }
    const options: OpenDialogOptions = {
      title: '添加文件',
      properties: ['openFile', 'multiSelections'],
      defaultPath: this.lastDialogDir()
    }
    const result =
      this.window === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(this.window, options)
    if (result.canceled || result.filePaths.length === 0) {
      return this.staged.list(conversationId)
    }
    this.rememberDialogDir(dirname(result.filePaths[0] ?? ''))
    return this.addStaged(
      conversationId,
      result.filePaths.map((path) => this.stagedSource(path, false))
    )
  }

  // 「图片」按钮只把图片放进待发区，发送时按原图发出
  async pickImages(conversationId: string): Promise<StagedAttachment[]> {
    this.stagingConversation(conversationId)
    const options: OpenDialogOptions = {
      title: '添加图片',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp'] }],
      defaultPath: this.lastDialogDir()
    }
    const result =
      this.window === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(this.window, options)
    if (result.canceled || result.filePaths.length === 0) {
      return this.staged.list(conversationId)
    }
    this.rememberDialogDir(dirname(result.filePaths[0] ?? ''))
    return this.addStaged(
      conversationId,
      result.filePaths.map((path) => this.stagedSource(path, false))
    )
  }

  // 剪贴板里的图片先落盘进待发区，按原图格式发送；群聊同样先存进待发区
  // Chromium 不把资源管理器复制的文件夹交给页面，只能回读 Windows 剪贴板的文件列表
  async clipboardPaths(): Promise<string[]> {
    if (process.platform !== 'win32') return []
    // 剪贴板偶尔会被占用，读失败时重试几次；PowerShell 用 STA，剪贴板 API 依赖消息泵
    const script =
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
      'for ($i = 0; $i -lt 6; $i++) { try { ' +
      'Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }; break ' +
      '} catch { Start-Sleep -Milliseconds 150 } }'
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-STA', '-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 4000, windowsHide: true, encoding: 'utf8' }
      )
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '' && existsSync(line))
    } catch {
      return []
    }
  }

  async pasteStaged(conversationId: string): Promise<StagedAttachment[]> {
    this.stagingConversation(conversationId)
    const dir = join(app.getPath('userData'), 'clipboard')
    mkdirSync(dir, { recursive: true })
    const paths: string[] = []
    const now = Date.now()
    for (const item of await clipboard.read()) {
      const type = item.types.find((value) => value.startsWith('image/'))
      if (type === undefined) continue
      const blob = await item.getType(type)
      if (!(blob instanceof Blob)) continue
      const path = join(dir, `clip-${now}-${paths.length}.${imageExtension(type)}`)
      writeFileSync(path, Buffer.from(await blob.arrayBuffer()))
      paths.push(path)
    }
    if (paths.length === 0) {
      throw new Error('剪贴板里没有可发送的图片或文件')
    }
    return this.addStaged(
      conversationId,
      paths.map((path) => this.stagedSource(path, true))
    )
  }

  // 群发窗口没有会话，待发区用 batch: 前缀的临时 id；其余 id 必须是真实会话
  private stagingConversation(conversationId: string): ConversationInfo | null {
    const conversation = this.repos.conversations.get(conversationId)
    if (conversation === null && !conversationId.startsWith('batch:')) {
      throw new Error('会话不存在')
    }
    return conversation
  }

  // 拖进窗口的文件：有磁盘路径的直接引用原文件，拖进来的文件夹在这里拦下
  stagePaths(conversationId: string, paths: string[], sticker = false): StagePathsResult {
    this.stagingConversation(conversationId)
    const sources: StagedSource[] = []
    const skipped: string[] = []
    for (const path of paths) {
      if (!existsSync(path)) {
        skipped.push(basename(path))
        continue
      }
      const stats = statSync(path)
      if (stats.isDirectory()) {
        const info = scanFolder(path)
        sources.push({
          path,
          name: basename(path),
          size: info.totalSize,
          kind: 'folder',
          temporary: false
        })
        continue
      }
      if (!stats.isFile()) {
        skipped.push(basename(path))
        continue
      }
      sources.push(this.stagedSource(path, false, sticker))
    }
    return { attachments: this.addStaged(conversationId, sources), skipped }
  }

  // 拖进来但拿不到磁盘路径的内容（网页里直接拖出的图）先落盘再进待发区
  stageBytes(
    conversationId: string,
    name: string,
    data: ArrayBuffer,
    sticker = false
  ): StagedAttachment[] {
    this.stagingConversation(conversationId)
    const dir = join(app.getPath('userData'), 'clipboard')
    mkdirSync(dir, { recursive: true })
    const label = sanitizeFileName(name) || '拖入的文件'
    const path = join(dir, `drop-${randomBytes(3).toString('hex')}-${label}`)
    writeFileSync(path, Buffer.from(data))
    return this.addStaged(conversationId, [
      {
        path,
        name: label,
        size: data.byteLength,
        kind: isImagePath(label) ? 'image' : 'file',
        temporary: true,
        ...(sticker ? { sticker: true } : {})
      }
    ])
  }

  removeStaged(conversationId: string, id: string): void {
    const file = this.staged.take(conversationId, id)
    if (file === null) return
    // 粘贴落盘的临时文件随手删掉；从磁盘选来的原文件不能碰
    if (file.temporary) {
      rmSync(file.path, { force: true })
    }
    this.emitStaged(conversationId)
  }

  // 依次发出待发附件，成功一张就移除一张，中途失败时剩下的留在待发区
  async sendStaged(conversationId: string, text = ''): Promise<void> {
    const conversation = this.repos.conversations.get(conversationId)
    // 图片与表情合并成一条消息，其余附件各自发送
    const entries = this.staged.list(conversationId)
    const images = entries.filter((entry) => entry.kind === 'image')
    if (images.length > 0) {
      const paths: string[] = []
      for (const entry of images) {
        const file = this.staged.file(entry.id)
        if (file === undefined) continue
        paths.push(file.path)
      }
      if (paths.length > 0) {
        const sticker = images.every((entry) => entry.sticker === true)
        if (conversation !== null && conversation.kind === 'group') {
          this.sendGroupImages(conversation, paths, sticker, text)
        } else {
          this.sendFiles(conversationId, paths, text, sticker)
        }
      }
      for (const entry of images) {
        this.staged.take(conversationId, entry.id)
      }
      logStartup(
        `待发区发出 ${paths.length} 张图片，剩余 ${this.staged.list(conversationId).length} 个`
      )
      this.emitStaged(conversationId)
    }
    for (;;) {
      const entry = this.staged.list(conversationId)[0]
      if (entry === undefined) break
      const file = this.staged.file(entry.id)
      if (file === undefined) {
        this.staged.take(conversationId, entry.id)
        this.emitStaged(conversationId)
        continue
      }
      if (conversation !== null && conversation.kind === 'group') {
        // 群里的文件走离线文件：发送前把文件登记成可被成员拉取的 share
        if (entry.kind === 'folder') {
          this.sendGroupFolder(conversation, file.path)
        } else {
          this.sendGroupFiles(conversation, [file.path])
        }
      } else if (entry.kind === 'folder') {
        await this.sendFolder(conversationId, file.path)
      } else {
        this.sendFiles(conversationId, [file.path])
      }
      this.staged.take(conversationId, entry.id)
      logStartup(`待发区发出 ${entry.name}，剩余 ${this.staged.list(conversationId).length} 个`)
      this.emitStaged(conversationId)
    }
  }

  // 群图片：一条群消息里的 img 卡片，按成员逐个投递，谁发 1019 就把原图推给谁
  // 群文件：登记成 share 后发一条带 file2 的群消息，成员按 share id 来拉
  private sendGroupFiles(conversation: ConversationInfo, paths: string[]): void {
    const groupId = conversation.id.startsWith('group:') ? conversation.id.slice(6) : ''
    const service = this.privateService
    const transfer = this.privateFiles
    if (groupId === '' || service === null || transfer === null) {
      throw new Error('内网通私有会话未就绪')
    }
    const selfId = privateUserId(this.settings.get())
    const targets: Array<{ userId: string; name: string; ip: string }> = []
    for (const member of this.repos.groups.members(groupId)) {
      if (member.userId === selfId) continue
      const ip = service.peerIpByUserId(member.userId)
      if (ip !== null && service.isReady(ip)) {
        targets.push({ userId: member.userId, name: member.name, ip })
      }
    }
    if (targets.length === 0) {
      throw new Error('群成员都不在线')
    }
    for (const path of paths) {
      const stats = statSync(path)
      if (!stats.isFile()) continue
      const fileId = this.nextFileId()
      const shareId = randomBytes(16).toString('hex')
      const name = basename(path)
      const fileTaskId = `pf${fileId}`
      // 群文件一个任务会被多个成员同时来取，不能用单连接的 privateFileTasks 记录
      transfer.registerOutgoing({ fileId, path, size: stats.size, reusable: true })
      this.groupShares.set(shareId, {
        fileId,
        size: stats.size,
        modified: Math.floor(stats.mtimeMs / 1000)
      })
      const now = Date.now()
      const payloadId = createPayloadId()
      const message = this.repos.messages.insertOutgoing(
        conversation.id,
        name,
        this.nextPrivateMessageId(),
        'file',
        JSON.stringify({
          source: 'private-group-file',
          groupId,
          shareId,
          fileTaskId,
          nwtPayloadId: payloadId,
          size: stats.size,
          downloadedBy: [],
          memberResults: initialGroupFileMemberResults(targets, now)
        })
      )
      this.fileLinks.set(fileTaskId, { conversationId: conversation.id, messageId: message.id })
      this.repos.messages.setStatus(message.id, 'sent')
      this.repos.conversations.touch(conversation.id, message.createdAt, 0)
      this.emit({ type: 'message', message: { ...message, status: 'sent' } })
      this.emitConversation(conversation.id)
      const task: FileTaskInfo = {
        id: fileTaskId,
        messageId: message.id,
        conversationId: conversation.id,
        direction: 'out',
        name,
        size: stats.size,
        mtime: Math.floor(stats.mtimeMs / 1000),
        fileId: String(fileId),
        packetId: 0,
        path,
        state: 'done',
        received: stats.size,
        error: '',
        createdAt: now,
        updatedAt: now
      }
      this.repos.files.upsert(task)
      this.emit({ type: 'file', file: task })
      this.groupFileTransfers.set(fileId, {
        fileId,
        shareId,
        groupId,
        messageId: message.id,
        name,
        size: stats.size,
        targets
      })
      for (const target of targets) {
        service.sendGroupFile(target.ip ?? '', {
          groupId,
          msgId: message.id,
          shareId,
          size: stats.size,
          path,
          folder: false,
          payloadId
        })
      }
      logStartup(`群文件已发 ${name} 文件号=${fileId} 成员=${targets.length}`)
    }
  }

  // 群文件夹：登记成 share 后发一条带 offline_folder 的群消息，成员按 share id 来要
  private sendGroupFolder(conversation: ConversationInfo, path: string): void {
    const groupId = conversation.id.startsWith('group:') ? conversation.id.slice(6) : ''
    const service = this.privateService
    if (groupId === '' || service === null) {
      throw new Error('内网通私有会话未就绪')
    }
    const selfId = privateUserId(this.settings.get())
    const targets: string[] = []
    for (const member of this.repos.groups.members(groupId)) {
      if (member.userId === selfId) continue
      const ip = service.peerIpByUserId(member.userId)
      if (ip !== null && service.isReady(ip)) targets.push(ip)
    }
    if (targets.length === 0) {
      throw new Error('群成员都不在线')
    }
    const info = scanFolder(path)
    const name = basename(path)
    const shareId = randomBytes(16).toString('hex')
    this.groupShares.set(shareId, {
      fileId: 0,
      size: info.totalSize,
      modified: Math.floor(statSync(path).mtimeMs / 1000),
      folder: {
        taskId: '',
        name: path,
        root: path,
        size: info.totalSize,
        items: info.items.map((item) => ({
          name: item.name,
          dir: item.dir,
          size: item.size,
          time: item.time
        }))
      }
    })
    const payloadId = createPayloadId()
    const message = this.repos.messages.insertOutgoing(
      conversation.id,
      name,
      this.nextPrivateMessageId(),
      'folder',
      JSON.stringify({
        source: 'private-group-folder',
        groupId,
        shareId,
        size: info.totalSize,
        count: info.items.length,
        dir: path,
        nwtPayloadId: payloadId
      })
    )
    this.repos.messages.setStatus(message.id, 'sent')
    this.repos.conversations.touch(conversation.id, message.createdAt, 0)
    this.emit({ type: 'message', message: { ...message, status: 'sent' } })
    this.emitConversation(conversation.id)
    this.groupFolderStates.set(shareId, {
      messageId: message.id,
      total: targets.length,
      ok: 0,
      failed: 0
    })
    for (const ip of targets) {
      service.sendGroupFile(ip, {
        groupId,
        msgId: message.id,
        shareId,
        // 真实客户端的文件夹消息里大小固定写 0，总大小以文件夹通道的开场帧为准
        size: 0,
        path,
        folder: true,
        payloadId
      })
    }
    logStartup(`群文件夹已发 ${name} share=${shareId} 成员=${targets.length}`)
  }

  private sendGroupImages(
    conversation: ConversationInfo,
    paths: string[],
    sticker = false,
    text = '',
    options: { allowEmpty?: boolean; parts?: RichPart[] } = {}
  ): { message: MessageInfo; status: 'sent' | 'failed' } {
    const groupId = conversation.id.startsWith('group:') ? conversation.id.slice(6) : ''
    const service = this.privateService
    const transfer = this.privateFiles
    if (groupId === '' || service === null || transfer === null) {
      throw new Error('内网通私有会话未就绪')
    }
    const selfId = privateUserId(this.settings.get())
    const targets: Array<{ userId: string; name: string; ip: string }> = []
    for (const member of this.repos.groups.members(groupId)) {
      if (member.userId === selfId) continue
      const ip = service.peerIpByUserId(member.userId)
      if (ip !== null && service.isReady(ip)) {
        targets.push({ userId: member.userId, name: member.name, ip })
      }
    }
    if (targets.length === 0 && options.allowEmpty !== true) {
      throw new Error('群成员都不在线')
    }
    const status: 'sent' | 'failed' = targets.length > 0 ? 'sent' : 'failed'
    const messageId = this.nextPrivateMessageId()
    const values: string[] = []
    const tasks: FileTaskInfo[] = []
    const sessions: Array<{ fileId: number; name: string; size: number }> = []
    const entries: Array<
      { kind: 'text'; text: string } | { kind: 'image'; path: string; sticker: boolean }
    > = []
    const usedStaged: string[] = []
    let effectiveSticker = sticker
    if (options.parts !== undefined) {
      let allStickers = true
      for (const part of options.parts) {
        if (part.kind === 'text') {
          if (part.text !== '') entries.push({ kind: 'text', text: part.text })
          continue
        }
        const staged = this.staged.file(part.stagedId)
        if (staged === undefined || !existsSync(staged.path)) continue
        entries.push({ kind: 'image', path: staged.path, sticker: staged.sticker === true })
        if (staged.sticker !== true) allStickers = false
        usedStaged.push(part.stagedId)
      }
      effectiveSticker = allStickers
    } else {
      if (text !== '') entries.push({ kind: 'text', text })
      for (const path of paths) entries.push({ kind: 'image', path, sticker })
    }
    const nodes: PrivateCardNode[] = []
    const segments: Array<{ kind: 'text'; text: string } | { kind: 'image'; value: string }> = []
    const textParts: string[] = []
    for (const entry of entries) {
      if (entry.kind === 'text') {
        nodes.push({ kind: 'text', text: entry.text })
        segments.push({ kind: 'text', text: entry.text })
        textParts.push(entry.text)
        continue
      }
      const path = entry.path
      const stats = statSync(path)
      if (!stats.isFile()) continue
      const fileId = this.nextFileId()
      const value = `${fileId}|${fileMd5(path)}`
      // 群图片会被多个成员分别拉取，源文件必须在每次连接结束后保留
      transfer.registerOutgoing({
        fileId,
        path,
        size: stats.size,
        window: value,
        reusable: true
      })
      const fileTaskId = `pf${fileId}`
      const now = Date.now()
      tasks.push({
        id: fileTaskId,
        messageId: 0,
        conversationId: conversation.id,
        direction: 'out',
        name: basename(path),
        size: stats.size,
        mtime: Math.floor(stats.mtimeMs / 1000),
        fileId: String(fileId),
        packetId: 0,
        path,
        state: 'waiting',
        received: 0,
        error: '',
        createdAt: now,
        updatedAt: now
      })
      values.push(value)
      nodes.push({ kind: 'image', value })
      segments.push({ kind: 'image', value })
      const pushes = targets.map((target) => ({
        ip: target.ip,
        taskId: this.nextPrivateTaskId(target.ip)
      }))
      this.privateImagePushes.set(fileId, pushes)
      sessions.push({ fileId, name: basename(path), size: stats.size })
    }
    if (values.length === 0) throw new Error('没有可发送的图片')
    const payloadId = createPayloadId()
    const preview = textParts.join('')
    const message = this.repos.messages.insertOutgoing(
      conversation.id,
      preview === '' ? '[图片]' : preview,
      messageId,
      'text',
      JSON.stringify({
        source: 'private-image',
        files: tasks.map((task) => task.id),
        segments,
        downloadedBy: [],
        memberResults: initialGroupFileMemberResults(targets, Date.now()),
        groupId,
        nwtPayloadId: payloadId,
        ...(effectiveSticker ? { sticker: true } : {})
      })
    )
    this.repos.messages.setStatus(message.id, status)
    // 先把文件任务交给渲染进程，气泡第一次渲染时就能拿到图片地址
    for (const task of tasks) {
      task.messageId = message.id
      this.fileLinks.set(task.id, { conversationId: conversation.id, messageId: message.id })
      this.repos.files.upsert(task)
      this.emit({ type: 'file', file: task })
    }
    for (const session of sessions) {
      this.groupFileTransfers.set(session.fileId, {
        fileId: session.fileId,
        shareId: '',
        groupId,
        messageId: message.id,
        name: session.name,
        size: session.size,
        targets
      })
    }
    this.repos.conversations.touch(conversation.id, message.createdAt, 0)
    this.emit({ type: 'message', message: { ...message, status } })
    this.emitConversation(conversation.id)
    for (const target of targets) {
      if (options.parts !== undefined) {
        service.sendGroupRichCard(target.ip, groupId, message.id, nodes)
      } else {
        service.sendGroupImage(target.ip, groupId, message.id, values, text, payloadId)
      }
    }
    for (const id of usedStaged) {
      this.staged.take(conversation.id, id)
    }
    if (usedStaged.length > 0) this.emitStaged(conversation.id)
    logStartup(`群图片已发卡片 ${values.length} 张 成员=${targets.length}`)
    return { message: this.repos.messages.getMessage(message.id) ?? message, status }
  }

  stagedImagePath(id: string): string | null {
    const file = this.staged.file(id)
    if (file === undefined || !existsSync(file.path)) {
      return null
    }
    return file.path
  }

  private addStaged(conversationId: string, sources: StagedSource[]): StagedAttachment[] {
    const attachments = this.staged.add(conversationId, sources)
    logStartup(`待发区加入 ${sources.length} 个附件，当前 ${attachments.length} 个`)
    this.emitStaged(conversationId)
    return attachments
  }

  private stagedSource(path: string, temporary: boolean, sticker = false): StagedSource {
    const stats = statSync(path)
    return {
      path,
      size: stats.size,
      kind: isImagePath(path) ? 'image' : 'file',
      temporary,
      ...(sticker ? { sticker: true } : {})
    }
  }

  private emitStaged(conversationId: string): void {
    this.emit({
      type: 'staged',
      conversationId,
      attachments: this.staged.list(conversationId)
    })
  }

  sendFiles(conversationId: string, paths: string[], text = '', sticker = false): void {
    this.sendFilesPrivate(conversationId, paths, sticker, text)
  }

  // 私有模式下的发送：先发 X_SEND_FILE 邀请，再发 X_OPERATE_SEND_FILE 开始，
  // 对端连到本机文件端口后由 PrivateFileTransfer 推数据
  private sendFilesPrivate(
    conversationId: string,
    paths: string[],
    sticker = false,
    text = ''
  ): void {
    const conversation = this.repos.conversations.get(conversationId)
    if (conversation === null || conversation.peerKey === null) {
      throw new Error('会话不存在')
    }
    const service = this.privateService
    const transfer = this.privateFiles
    if (service === null || transfer === null) {
      throw new Error('内网通私有文件通道未启动')
    }
    const peer = this.repos.peers.get(conversation.peerKey)
    if (peer === null) {
      throw new Error('联系人不在线')
    }
    const ready = service.isReady(peer.ip)
    if (!ready) {
      // 文件排队时同样要发起会话，等 onReady 后由 flushQueuedMessages 补发
      service.ensureSession(peer.ip)
    }
    const images = paths.filter((path) => isImagePath(basename(path)))
    if (images.length > 0) {
      this.sendPrivateImages(conversation, peer.ip, peer.key, images, sticker, text, {
        allowOffline: true
      })
    }
    const files = paths.filter((path) => !isImagePath(basename(path)))
    if (files.length === 0) return
    if (ready && service.peerFilePort(peer.ip) <= 0) {
      throw new Error('对端没有公布文件通道端口')
    }
    for (const path of files) {
      const stats = statSync(path)
      if (!stats.isFile()) {
        continue
      }
      const fileId = this.nextFileId()
      const taskId = this.nextPrivateTaskId(peer.ip)
      const name = basename(path)
      const offer = {
        taskId,
        fileId,
        name: path,
        size: stats.size,
        lastModify: fileTimeFromMs(stats.mtimeMs)
      }
      transfer.registerOutgoing({ fileId, path, size: stats.size })
      const fileTaskId = `pf${fileId}`
      this.privateFileTasks.set(fileId, { fileTaskId, direction: 'out', taskId, ip: peer.ip })
      const now = Date.now()
      const task: FileTaskInfo = {
        id: fileTaskId,
        messageId: null,
        conversationId,
        peerKey: peer.key,
        direction: 'out',
        name,
        size: stats.size,
        mtime: Math.floor(stats.mtimeMs / 1000),
        fileId: String(fileId),
        packetId: 0,
        path,
        state: 'waiting',
        received: 0,
        error: '',
        createdAt: now,
        updatedAt: now
      }
      this.repos.files.upsert(task)
      this.handleFileUpdate(task)
      if (ready) {
        if (!service.sendFileOffer(peer.ip, offer)) {
          throw new Error('内网通私有会话未就绪')
        }
        service.sendOperateSendFile(peer.ip, taskId, 2)
      } else {
        const link = this.fileLinks.get(fileTaskId)
        const message = link === undefined ? null : this.repos.messages.getMessage(link.messageId)
        if (message !== null) {
          this.repos.messages.setStatus(message.id, 'queued')
          this.emit({ type: 'message', message: { ...message, status: 'queued' } })
        }
        logStartup(`文件已排队，等待对方上线 ${name}`)
      }
    }
  }

  // 多张图片（包括表情）合并成一条消息发出，对端会按 dt 里的多个 img 节点取图
  // 网关离线重试时用 reuseMessageId 复用第一次的气泡，避免每条重试都多一条消息
  private sendPrivateImages(
    conversation: ConversationInfo,
    ip: string,
    peerKey: string,
    paths: string[],
    sticker: boolean,
    text = '',
    options: { reuseMessageId?: number; allowOffline?: boolean } = {}
  ): { message: MessageInfo; nwtMsgId: number; status: 'sent' | 'queued' } {
    const service = this.privateService
    const transfer = this.privateFiles
    if (service === null || transfer === null) {
      throw new Error('内网通私有文件通道未启动')
    }
    const ready = service.isReady(ip)
    if (!ready) {
      if (options.allowOffline !== true) {
        throw new Error('内网通私有会话未就绪')
      }
      // 对方在线但会话还没建立时要主动发起，否则消息会一直排队等不到 onReady
      service.ensureSession(ip)
    }
    const reuse =
      options.reuseMessageId === undefined
        ? null
        : this.repos.messages.getMessage(options.reuseMessageId)
    const messageId = reuse === null ? this.nextPrivateMessageId() : reuse.remoteSeq
    const values: string[] = []
    const tasks: FileTaskInfo[] = []
    for (const path of paths) {
      const stats = statSync(path)
      if (!stats.isFile()) continue
      const fileId = this.nextFileId()
      const taskId = this.nextPrivateTaskId(ip)
      const value = `${fileId}|${fileMd5(path)}`
      transfer.registerOutgoing({ fileId, path, size: stats.size, window: value })
      const fileTaskId = `pf${fileId}`
      this.privateFileTasks.set(fileId, { fileTaskId, direction: 'out', taskId, ip })
      const now = Date.now()
      tasks.push({
        id: fileTaskId,
        messageId: 0,
        conversationId: conversation.id,
        peerKey,
        direction: 'out',
        name: basename(path),
        size: stats.size,
        mtime: Math.floor(stats.mtimeMs / 1000),
        fileId: String(fileId),
        packetId: 0,
        path,
        state: 'waiting',
        received: 0,
        error: '',
        createdAt: now,
        updatedAt: now
      })
      values.push(value)
      this.privateImagePushes.set(fileId, [{ ip, taskId }])
    }
    if (values.length === 0) {
      throw new Error('没有可发送的图片')
    }
    const payloadId = createPayloadId()
    const meta = JSON.stringify({
      source: 'private-image',
      files: tasks.map((task) => task.id),
      segments: [
        ...(text === '' ? [] : [{ kind: 'text', text }]),
        ...values.map((value) => ({ kind: 'image', value }))
      ],
      nwtPayloadId: payloadId,
      ...(sticker ? { sticker: true } : {})
    })
    // 刚上线 2 秒内先不发卡片，等会话稳定；其它情况在线立即发，离线排队
    const readyAt = this.imageCardReadyAt.get(ip) ?? 0
    const debounce = ready && Date.now() - readyAt < IMAGE_CARD_DEBOUNCE_MS
    const status: 'sent' | 'queued' = ready ? 'sent' : 'queued'
    let message: MessageInfo
    if (reuse === null) {
      message = this.repos.messages.insertOutgoing(
        conversation.id,
        text === '' ? '[图片]' : text,
        messageId,
        'text',
        meta
      )
    } else {
      this.repos.messages.setRemoteSeq(reuse.id, messageId)
      this.repos.messages.setMeta(reuse.id, meta)
      message = this.repos.messages.getMessage(reuse.id) ?? reuse
    }
    this.repos.messages.setStatus(message.id, debounce ? 'sending' : status)
    // 先把文件任务交给渲染进程，气泡第一次渲染时就能拿到图片地址
    for (const task of tasks) {
      task.messageId = message.id
      this.fileLinks.set(task.id, { conversationId: conversation.id, messageId: message.id })
      this.repos.files.upsert(task)
      this.handleFileUpdate(task)
    }
    this.repos.conversations.touch(conversation.id, message.createdAt, 0)
    if (ready) {
      if (debounce) {
        this.pendingImageCards.set(message.id, ip)
        this.scheduleImageCardFlush(ip, readyAt)
      } else {
        service.sendImageCard(ip, message.id, values, text, payloadId)
      }
    }
    const updated = this.repos.messages.getMessage(message.id) ?? message
    this.emit({ type: 'message', message: updated })
    this.emitConversation(conversation.id)
    return { message: updated, nwtMsgId: messageId, status }
  }

  private nextPrivateMessageId(): number {
    this.privateSeq = (this.privateSeq + 1) >>> 0
    return nextPrivateSeq(Date.now(), this.privateSeq)
  }

  private nextPrivateTaskId(ip: string): string {
    const next = (this.privateTaskIds.get(ip) ?? 0) + 1
    this.privateTaskIds.set(ip, next)
    return String(next)
  }

  async openFile(id: string): Promise<void> {
    const task = this.repos.files.get(id)
    if (task === null || task.state !== 'done' || task.path === '') {
      throw new Error('文件尚未接收完成')
    }
    if (!existsSync(task.path)) {
      throw new Error('文件已被移动或删除')
    }
    const error = await shell.openPath(task.path)
    if (error !== '') {
      throw new Error(error)
    }
  }

  // 把图片本身放进剪贴板，方便直接粘到别的程序里
  async copyImage(id: string): Promise<void> {
    const task = this.repos.files.get(id)
    if (task === null || task.path === '' || !existsSync(task.path)) {
      throw new Error('图片文件已被移动或删除')
    }
    // 收到的图片会按文件头改成真实扩展名，任务里的显示名可能还是 image-<id>.png，按实际路径判断
    const type = imageMimeOf(basename(task.path))
    if (type === '') {
      throw new Error('这张图片的格式不支持复制')
    }
    const data = readFileSync(task.path)
    await clipboard.write([new ClipboardItem({ [type]: new Blob([data], { type }) })])
  }

  // 全局快捷键“打开接收目录”
  async openReceiveDir(): Promise<void> {
    mkdirSync(this.receiveDir, { recursive: true })
    const error = await shell.openPath(this.receiveDir)
    if (error !== '') {
      throw new Error(error)
    }
  }

  // 文件夹消息里的“打开文件夹”：只接受真实存在的目录
  async openPath(path: string): Promise<void> {
    if (path === '' || !existsSync(path) || !statSync(path).isDirectory()) {
      throw new Error('文件夹已被移动或删除')
    }
    const error = await shell.openPath(path)
    if (error !== '') {
      throw new Error(error)
    }
  }

  // 历史窗口判断文件或目录还在不在磁盘上
  pathExists(path: string): boolean {
    return path !== '' && existsSync(path)
  }

  revealFile(id: string): void {
    const task = this.repos.files.get(id)
    if (task === null || task.state !== 'done' || task.path === '') {
      throw new Error('文件尚未接收完成')
    }
    if (!existsSync(task.path)) {
      throw new Error('文件已被移动或删除')
    }
    shell.showItemInFolder(task.path)
  }

  revealPath(path: string): void {
    if (path === '' || !existsSync(path)) {
      throw new Error('文件已被移动或删除')
    }
    shell.showItemInFolder(path)
  }

  async saveFileAs(id: string): Promise<void> {
    const task = this.repos.files.get(id)
    if (task === null || task.state !== 'done' || task.path === '') {
      throw new Error('文件尚未接收完成')
    }
    const last = this.lastDialogDir()
    const options: SaveDialogOptions = {
      defaultPath: last === undefined ? basename(task.path) : join(last, basename(task.path)),
      title: '另存为'
    }
    const result =
      this.window === null
        ? await dialog.showSaveDialog(options)
        : await dialog.showSaveDialog(this.window, options)
    if (result.canceled || result.filePath === undefined) {
      return
    }
    this.rememberDialogDir(dirname(result.filePath))
    copyFileSync(task.path, result.filePath)
  }

  applySettings(settings: Settings): void {
    if (this.autoPresence !== null && settings.identity.status !== 2) {
      this.autoPresence = null
    }
    const profile = privateProfile(settings)
    this.privateService?.updateProfile(profile)
    if (
      this.lastPrivateProfile !== null &&
      JSON.stringify(this.lastPrivateProfile) !== JSON.stringify(profile)
    ) {
      this.privateService?.broadcastChangeInfo()
    }
    this.lastPrivateProfile = profile
    if (settings.identity.status !== this.lastStatus) {
      this.lastStatus = settings.identity.status
      this.privateService?.broadcastChangeStatus(settings.identity.status)
      this.emit({ type: 'local-status', status: settings.identity.status })
    }
    // 新消息提醒总开关的改动立即反映到闪烁状态
    this.notifications.refresh()
    const nextRpc = settings.network.rpc
    if (this.lastRpc !== null && this.lastRpc.token !== nextRpc.token) {
      this.gateway?.setToken(nextRpc.token)
    }
    // 开关是手动按钮，切换后立即启停；监听地址与端口只在运行中变更时才需要点「重启」
    const prevRpc = this.appliedRpc
    if (prevRpc !== null && prevRpc.enabled !== nextRpc.enabled) {
      this.appliedRpc = nextRpc
      this.enqueueGateway(async () => {
        const current = this.settings.get().network.rpc
        if (current.enabled) {
          if (this.gateway === null) await this.startGateway()
        } else if (this.gateway !== null) {
          await this.stopGateway()
        }
        this.appliedRpc = current
      })
    }
    this.lastRpc = nextRpc
  }

  firewallPorts(): { udp: number[]; tcp: number[] } {
    const settings = this.settings.get()
    const udp = [settings.network.privatePort]
    const enetPort = this.privateService?.localEnetPort ?? settings.network.privateEnetPort
    if (enetPort > 0) udp.push(enetPort)
    const tcp = [settings.network.privateFilePort, settings.network.privateFolderPort]
    if (settings.network.rpc.enabled) tcp.push(settings.network.rpc.port)
    return {
      udp: udp.filter((port) => port > 0),
      tcp: tcp.filter((port) => port > 0)
    }
  }

  setStatus(status: number): void {
    if (!isPresenceStatus(status)) {
      throw new Error('在线状态无效')
    }
    this.autoPresence = null
    if (this.settings.get().identity.status === status) return
    this.settings.update({ identity: { status } })
    this.applySettings(this.settings.get())
  }

  evaluateIdleStatus(idleSeconds: number): void {
    const current = this.settings.get().identity.status
    if (!isPresenceStatus(current)) return
    const decision = resolveIdlePresence(idleSeconds, current, this.autoPresence)
    this.autoPresence = decision.auto
    if (decision.status !== current) {
      logStartup(
        `presence: idle ${Math.floor(idleSeconds)}s, status ${current} -> ${decision.status}`
      )
      this.applyStatus(decision.status)
    }
  }

  private applyStatus(status: PresenceStatus): void {
    if (this.settings.get().identity.status === status) return
    this.settings.update({ identity: { status } })
    this.applySettings(this.settings.get())
  }

  avatarPath(md5: string): string | null {
    return this.avatars.has(md5) ? this.avatars.path(md5) : null
  }

  // 群头像请求按 md5 找本地缓存；只有群主本地会有这张图，成员取到后也能转发
  private findGroupPhoto(body: Buffer): { path: string; size: number } | null {
    const md5 = findUtf16Md5(body)
    if (md5 === '') return null
    const group = this.repos.groups.list().find((item) => item.photoMd5 === md5)
    if (group === undefined) return null
    const path = this.avatars.path(md5)
    if (!existsSync(path)) return null
    return { path, size: statSync(path).size }
  }

  // 选一张图作为头像：居中裁成正方形再缩到 96×96，和真实客户端的头像尺寸一致
  async pickAvatar(): Promise<void> {
    const path = await this.chooseImage('选择头像')
    if (path === null) return
    const png = this.squarePng(path)
    const md5 = AvatarStore.md5(png)
    this.avatars.put(md5, png)
    const identity = this.settings.get().identity
    // 图片没变就沿用旧的 USER_FACE id，对端不用重新取图
    const avatarId =
      identity.avatarMd5 === md5 && identity.avatarId > 0
        ? identity.avatarId
        : Math.max(1, randomBytes(4).readUInt32BE(0) & 0x7fffffff)
    const settings = this.settings.update({ identity: { avatarMd5: md5, avatarId } })
    this.applySettings(settings)
    this.privateService?.broadcastChangeInfo()
    this.emit({ type: 'settings', settings })
    logStartup(`头像已更新 md5=${md5} id=${avatarId}`)
  }

  // 只有群主可以改群头像；改完按整份群资料推给成员
  async pickGroupAvatar(groupId: string, path?: string): Promise<void> {
    const group = this.requireGroup(groupId)
    const selfId = privateUserId(this.settings.get())
    if (group.master !== selfId) {
      throw new Error('只有群主可以修改群头像')
    }
    const source = path ?? (await this.chooseImage('选择群头像'))
    if (source === null) return
    const png = this.squarePng(source)
    const md5 = AvatarStore.md5(png)
    this.avatars.put(md5, png)
    this.storeGroupPhoto(group, md5)
  }

  private storeGroupPhoto(group: QGroupInfo, md5: string): void {
    const info = { ...this.privateInfoOf(group), photoMd5: md5, infoVersion: group.infoVersion + 1 }
    this.repos.groups.upsert({ ...info, updatedAt: Date.now() })
    const service = this.privateService
    const selfId = privateUserId(this.settings.get())
    for (const member of this.repos.groups.members(group.id)) {
      if (member.userId === selfId) continue
      const ip = service?.peerIpByUserId(member.userId) ?? null
      if (ip === null) continue
      service?.sendGroupPushInfo(ip, info)
    }
    this.emitGroup(group.id)
    this.emitConversation(groupConversationId(group.id))
    logStartup(`群头像已更新 群号=${group.id} md5=${md5} 版本=${info.infoVersion}`)
  }

  // 选完目录先解密并汇总，界面据此显示可选的会话清单
  async previewNwtImport(): Promise<NwtImportPreview> {
    const dir = await this.chooseDirectory('选择内网通安装目录')
    if (dir === null) {
      return {
        canceled: true,
        source: '',
        privateId: '',
        displayName: '',
        hasAvatar: false,
        groupCount: 0,
        messageCount: 0,
        sessions: []
      }
    }
    this.rememberDialogDir(dir)
    const data = readNwtData(dir)
    const history = readNwtHistory(dir)
    this.pendingNwt = { source: data.root, data, history }
    const messageCount = history.sessions.reduce((total, item) => total + item.count, 0)
    logStartup(
      `内网通数据预览 ${data.root} 用户=${data.privateId} 群=${data.groups.length} 会话=${history.sessions.length}`
    )
    return {
      canceled: false,
      source: data.root,
      privateId: data.privateId,
      displayName:
        data.profile.displayName !== ''
          ? data.profile.displayName
          : this.settings.get().identity.displayName,
      hasAvatar: data.avatar !== null,
      groupCount: data.groups.length,
      messageCount,
      sessions: history.sessions.map((item) => ({
        key: item.key,
        kind: item.kind,
        title: item.title,
        count: item.count,
        firstAt: item.firstAt,
        lastAt: item.lastAt
      }))
    }
  }

  // 按用户勾选的范围导入；身份变了就重启私有服务，让对端看到同一个用户
  async applyNwtImport(request: NwtImportRequest): Promise<NwtImportSummary> {
    const pending = this.pendingNwt
    if (pending === null) {
      throw new Error('没有待导入的数据，请重新选择内网通目录')
    }
    const previousId = this.settings.get().identity.privateId
    const summary = applyNwtImport({
      data: pending.data,
      settings: this.settings,
      repos: this.repos,
      avatars: this.avatars,
      randomAvatarId: () => Math.max(1, randomBytes(4).readUInt32BE(0) & 0x7fffffff),
      scope: { identity: request.includeIdentity, groups: request.includeGroups }
    })
    const result = applyNwtHistory({
      history: pending.history,
      selected: request.sessions,
      repos: this.repos,
      db: this.db
    })
    this.pendingNwt = null
    logStartup(
      `内网通数据导入 ${pending.source} 用户=${summary.privateId} 群=${summary.groupCount} 会话=${result.conversations} 消息=${result.messages} 跳过=${result.skipped}`
    )
    if (request.includeIdentity && summary.privateId !== previousId) {
      await this.stop()
      await this.start()
    } else {
      this.applySettings(this.settings.get())
    }
    this.emit({ type: 'settings', settings: this.settings.get() })
    return {
      displayName: summary.displayName,
      privateId: summary.privateId,
      groupCount: summary.groupCount,
      avatarImported: summary.avatarImported,
      sessions: result.conversations,
      messages: result.messages,
      files: result.files,
      skipped: result.skipped
    }
  }

  // 设置页选择接收目录；取消返回 null
  async pickReceiveDir(): Promise<string | null> {
    const current = this.settings.get().files.receiveDir
    const fallback = join(app.getPath('downloads'), this.appInfo.name)
    const options: OpenDialogOptions = {
      title: '选择接收目录',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: current !== '' && existsSync(current) ? current : fallback
    }
    const run =
      this.window === null
        ? dialog.showOpenDialog(options)
        : dialog.showOpenDialog(this.window, options)
    const result = await run
    if (result.canceled) return null
    return result.filePaths[0] ?? null
  }

  private chooseDirectory(title: string): Promise<string | null> {
    const options: OpenDialogOptions = {
      title,
      properties: ['openDirectory'],
      defaultPath: this.lastDialogDir()
    }
    const run =
      this.window === null
        ? dialog.showOpenDialog(options)
        : dialog.showOpenDialog(this.window, options)
    return run.then((result) => (result.canceled ? null : (result.filePaths[0] ?? null)))
  }

  private chooseImage(title: string): Promise<string | null> {
    const options: OpenDialogOptions = {
      title,
      properties: ['openFile'],
      defaultPath: this.lastDialogDir(),
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp'] }]
    }
    const run =
      this.window === null
        ? dialog.showOpenDialog(options)
        : dialog.showOpenDialog(this.window, options)
    return run.then((result) => {
      if (result.canceled) return null
      const path = result.filePaths[0] ?? null
      if (path !== null) this.rememberDialogDir(dirname(path))
      return path
    })
  }

  // 居中裁成正方形再缩到 96×96，个人头像和群头像一致
  private squarePng(path: string): Buffer {
    const image = nativeImage.createFromPath(path)
    const size = image.getSize()
    if (size.width <= 0 || size.height <= 0) {
      throw new Error('无法读取这张图片')
    }
    const edge = Math.min(size.width, size.height)
    const square = image.crop({
      x: Math.floor((size.width - edge) / 2),
      y: Math.floor((size.height - edge) / 2),
      width: edge,
      height: edge
    })
    return square.resize({ width: 96, height: 96, quality: 'best' }).toPNG()
  }

  clearAvatar(): void {
    const settings = this.settings.update({ identity: { avatarMd5: '', avatarId: 0 } })
    this.applySettings(settings)
    this.privateService?.broadcastChangeInfo()
    this.emit({ type: 'settings', settings })
    logStartup('头像已移除')
  }

  // 群头像：成员从群主那里按 md5 取，取到后刷新群资料
  private fetchGroupPhoto(groupId: string, md5: string): void {
    if (md5 === '' || this.avatars.has(md5)) return
    const group = this.repos.groups.get(groupId)
    if (group === null) return
    const selfId = privateUserId(this.settings.get())
    if (group.master === selfId) return
    const transfer = this.privateFiles
    const ip = this.privateService?.peerIpByUserId(group.master) ?? null
    if (transfer === null || ip === null) return
    const key = `group|${ip}|${md5}`
    if (this.avatarFetches.has(key)) return
    this.avatarFetches.add(key)
    void (async () => {
      try {
        const savePath = this.avatars.path(md5)
        const ports = [9013]
        const advertised = this.privateService?.peerFilePort(ip) ?? 0
        if (advertised > 0 && !ports.includes(advertised)) ports.push(advertised)
        let lastError: Error | null = null
        for (const port of ports) {
          try {
            await transfer.fetchGroupPhoto({
              ip,
              port,
              md5,
              savePath,
              maxBytes: 4 * 1024 * 1024
            })
            lastError = null
            break
          } catch (error) {
            lastError = error instanceof Error ? error : new Error(String(error))
            logStartup(`取头像 ${ip}:${port} 失败: ${lastError.message}`)
          }
        }
        if (lastError !== null) throw lastError
        const saved = this.avatars.read(md5)
        if (saved === null || AvatarStore.md5(saved) !== md5) {
          rmSync(savePath, { force: true })
          throw new Error('取到的群头像与公布的 md5 不一致')
        }
        logStartup(`群头像已缓存 群号=${groupId} md5=${md5}`)
        this.emitGroup(groupId)
        this.emitConversation(groupConversationId(groupId))
      } catch (error) {
        logStartup(`取群头像失败 群号=${groupId} md5=${md5}: ${(error as Error).message}`)
      } finally {
        this.avatarFetches.delete(key)
      }
    })()
  }

  // 对端换了头像：本地没缓存就去它的文件端口取，取到后按 md5 存进头像目录
  private fetchPeerAvatar(ip: string, avatarId: number, md5: string): void {
    if (md5 === '' || this.avatars.has(md5)) return
    if (avatarId <= 0) return
    const key = `${ip}|${md5}`
    if (this.avatarFetches.has(key)) return
    const transfer = this.privateFiles
    if (transfer === null) return
    this.avatarFetches.add(key)
    void (async () => {
      try {
        const savePath = this.avatars.path(md5)
        // 真实客户端的头像服务固定在 9013；文件端口改了也先试默认端口
        const ports = [9013]
        const advertised = this.privateService?.peerFilePort(ip) ?? 0
        if (advertised > 0 && !ports.includes(advertised)) ports.push(advertised)
        let lastError: Error | null = null
        for (const port of ports) {
          try {
            await transfer.fetchAvatar({
              ip,
              port,
              fileId: avatarId,
              savePath,
              maxBytes: 4 * 1024 * 1024
            })
            lastError = null
            break
          } catch (error) {
            lastError = error instanceof Error ? error : new Error(String(error))
            logStartup(`取头像 ${ip}:${port} 失败: ${lastError.message}`)
          }
        }
        if (lastError !== null) throw lastError
        const saved = this.avatars.read(md5)
        if (saved === null || AvatarStore.md5(saved) !== md5) {
          rmSync(savePath, { force: true })
          throw new Error('取到的头像与公布的 md5 不一致')
        }
        logStartup(`对端头像已缓存 ${md5}`)
        this.emit({ type: 'peers', peers: this.peerList() })
      } catch (error) {
        logStartup(`取对端头像失败 ${ip} md5=${md5}: ${(error as Error).message}`)
      } finally {
        this.avatarFetches.delete(key)
      }
    })()
  }

  private handleFileUpdate(file: FileTaskInfo): void {
    const peerKey = file.peerKey
    if (peerKey === undefined || peerKey === '') {
      logStartup('file update without peer key: ' + file.id)
      return
    }
    let link = this.fileLinks.get(file.id)
    if (link === undefined) {
      const peer = this.repos.peers.get(peerKey)
      const conversation = this.repos.conversations.ensureDirect(
        peerKey,
        peer?.alias || peer?.name || peerKey
      )
      const text = file.name
      const meta = JSON.stringify({ fileId: file.id })
      const message =
        file.direction === 'in'
          ? this.repos.messages.insertIncoming(conversation.id, text, file.packetId, 'file', meta)
          : this.repos.messages.insertOutgoing(conversation.id, text, file.packetId, 'file', meta)
      if (file.direction === 'out') {
        this.repos.messages.setStatus(message.id, file.state === 'waiting' ? 'waiting' : 'sent')
      }
      this.repos.conversations.touch(
        conversation.id,
        message.createdAt,
        file.direction === 'in' ? 1 : 0
      )
      link = { conversationId: conversation.id, messageId: message.id }
      this.fileLinks.set(file.id, link)
      // 发出的文件在对方确认前是“等待对方接收”，确认后才显示发送中
      this.emit({
        type: 'message',
        message:
          file.direction === 'out'
            ? { ...message, status: file.state === 'waiting' ? 'waiting' : 'sent' }
            : message
      })
      this.emitConversation(conversation.id)
      if (file.direction === 'in') {
        this.notifications.notify({
          conversationId: conversation.id,
          title: peer?.alias || peer?.name || conversation.title,
          body: `收到文件：${file.name}`,
          muted: conversation.muted,
          unread: this.unreadTotal()
        })
      }
    }
    const persisted: FileTaskInfo = {
      ...file,
      conversationId: link.conversationId,
      messageId: link.messageId
    }
    this.repos.files.upsert(persisted)
    this.emit({ type: 'file', file: persisted })
  }

  // 文件号在帧头里是 64 位字段；这里仍生成 32 位小整数，
  // 兼容历史数据和真实客户端的既有习惯
  private nextFileId(): number {
    if (this.fileSeq === 0) {
      this.fileSeq = 100000 + (Date.now() % 800000)
    }
    this.fileSeq += 1
    return this.fileSeq
  }

  private handlePeers(peers: PeerInfo[]): void {
    // 联系人事件在握手风暴里可能每秒几十次，合并成最多每 200 毫秒一次
    this.pendingPeers = peers
    if (this.peersFlushTimer !== null) return
    this.peersFlushTimer = setTimeout(() => {
      this.peersFlushTimer = null
      const next = this.pendingPeers
      this.pendingPeers = null
      if (next !== null) this.flushPeers(next)
    }, 200)
    this.peersFlushTimer.unref()
  }

  private flushPeers(peers: PeerInfo[]): void {
    // 退出过程中数据库可能已经关闭，此时不再写联系人
    if (!this.started) return
    const aliases = new Map(this.repos.peers.list().map((peer) => [peer.key, peer.alias]))
    for (const peer of peers) {
      this.repos.peers.upsert(peer)
      const conversationId = directConversationId(peer.key)
      const existing = this.repos.conversations.get(conversationId)
      if (!peer.online && existing === null) continue
      const title = aliases.get(peer.key)?.trim() || peer.name || peer.user || peer.ip
      if (existing === null) {
        const conversation = this.repos.conversations.ensureDirect(peer.key, title)
        this.emit({ type: 'conversation', conversation })
      } else if (existing.title !== title) {
        // 昵称、别名或账号在握手后变化时，会话标题跟着联系人一起更新。
        this.repos.conversations.setTitle(conversationId, title)
        this.emitConversation(conversationId)
      }
    }
    this.emit({ type: 'peers', peers: this.peerList() })
  }

  // 只有 inbox 真正插入成功后才广播消息、增加未读并触发通知
  private afterPrivateIncoming(input: PrivateIncomingInput, message: MessageInfo): void {
    this.emit({ type: 'message', message })
    this.emitConversation(message.conversationId)
    const current = this.repos.conversations.get(message.conversationId)
    if (current !== null) {
      this.notifications.notify({
        conversationId: current.id,
        title: input.peerName || current.title,
        body: input.text,
        muted: current.muted,
        unread: this.unreadTotal()
      })
    }
  }

  private handleStatus(peerKey: string, seq: number, status: 'delivered' | 'read'): void {
    const conversationId = directConversationId(peerKey)
    this.updatePrivateMessageStatus(conversationId, seq, status)
    if (status === 'delivered') {
      this.emitGateway({ kind: 'delivered', conversationId, nwtMsgId: seq })
    }
  }

  // 传输层状态只前进不后退：迟到的 1005 不能把已经置为 read 的消息降回 delivered
  private updatePrivateMessageStatus(
    conversationId: string,
    seq: number,
    status: 'delivered' | 'read' | 'failed'
  ): void {
    const row = this.db
      .prepare(
        "SELECT id, status FROM messages WHERE conversation_id = ? AND direction = 'out' AND remote_seq = ? ORDER BY id DESC LIMIT 1"
      )
      .get(conversationId, seq) as { id: number; status: string } | undefined
    if (row === undefined) {
      return
    }
    this.updatePrivateMessageStatusById(row.id, status)
  }

  private updatePrivateMessageStatusById(
    id: number,
    status: 'delivered' | 'read' | 'failed'
  ): void {
    const message = this.repos.messages.getMessage(id)
    if (message === null || message.status === status || message.status === 'read') {
      return
    }
    this.repos.messages.setStatus(id, status)
    const updated = this.repos.messages.getMessage(id)
    if (updated !== null) {
      this.emit({ type: 'message', message: updated })
    }
  }

  private handlePrivateReadReceipt(ip: string, text: string): void {
    debugLog('message', '收到已读回执', { ip, textLength: text.length })
    const peerKey = this.registry.peerKeyForIp(ip)
    if (peerKey === null) {
      logStartup(`忽略来自 ${ip} 的已读回执：没有对应的联系人`)
      return
    }
    const message = this.repos.messages.findUnreadOutgoingPrivateText(
      directConversationId(peerKey),
      text
    )
    if (message !== null) {
      this.privateOutstanding.delete(message.remoteSeq)
      this.updatePrivateMessageStatusById(message.id, 'read')
      return
    }
    logStartup(`收到来自 ${ip} 的已读回执，没有找到对应的待确认文字消息`)
  }

  private handlePrivateText(
    ip: string,
    msgId: number,
    text: string,
    images: PrivateImageRef[],
    segments: PrivateContentSegment[],
    payloadId: string,
    offline: boolean,
    receiptRequest?: ReadReceiptKind
  ): void {
    debugLog('message', '收到私有消息', {
      ip,
      msgId,
      textLength: text.length,
      images: images.length,
      segments: segments.length,
      payloadId,
      offline,
      receiptRequest
    })
    const peerKey = this.registry.peerKeyForIp(ip)
    if (peerKey === null) {
      logStartup(`忽略来自 ${ip} 的私有消息：没有对应的联系人`)
      return
    }
    const peer = this.repos.peers.get(peerKey)
    const stickers = images.filter((ref) => ref.sticker === true)
    const photos = images.filter((ref) => ref.sticker !== true)
    const metaRecord: Record<string, unknown> = {
      source: 'private',
      msgId: String(msgId),
      nwtPayloadId: payloadId
    }
    if (stickers.length > 0) metaRecord.sticker = stickers[0].value
    if (segments.length > 0) metaRecord.segments = segments
    if (receiptRequest !== undefined) metaRecord.receiptRequest = receiptRequest
    const meta = JSON.stringify(metaRecord)
    const body = text === '' && stickers.length > 0 ? '[表情]' : text
    const message = this.privateInbox.receive({
      senderId: peer?.user || peerKey,
      peerKey,
      peerName: peer?.alias || peer?.name || ip,
      text: body,
      remoteSeq: msgId,
      payloadId,
      meta
    })
    if (offline) {
      this.privateService?.ackReceivedText(ip, msgId)
    }
    if (message === null) {
      logStartup(`忽略重复私有消息 payloadId=${payloadId}（${peer?.user || peerKey}）`)
      return
    }
    this.emitGateway({
      kind: 'text-in',
      imMessageId: message.id,
      conversationId: message.conversationId,
      conversationType: 'private',
      sender: {
        protocolId: peerKey,
        username: peer?.user || peerKey,
        displayName: peer?.alias || peer?.name || ip,
        hostname: peer?.host ?? ''
      },
      text: body,
      timestamp: message.createdAt
    })
    if (photos.length > 0) {
      this.requestImages(ip, message.id, photos)
    }
  }

  // 图片消息只带发送方缓存里的编号，先回 retrieve 消息请对方推原图，
  // 再按几种可能的操作指令依次探测，哪种能触发 1009 一看抓包就知道
  private requestImages(
    ip: string,
    messageId: number,
    images: PrivateImageRef[],
    conversationId?: string
  ): void {
    const service = this.privateService
    if (service === null) return
    const pending: PrivateImageRef[] = []
    for (const ref of images) {
      if (this.privateFileTasks.has(ref.id)) continue
      const md5 = ref.value.split('|')[1] ?? ''
      if (md5 !== '') this.privateImageMd5.set(ref.id, md5)
      if (md5 !== '') {
        const cached = this.repos.images.get(md5)
        if (cached !== null && existsSync(cached.path)) {
          this.useCachedImage(ip, messageId, ref, cached.path, cached.size, conversationId)
          continue
        }
      }
      this.privateImageMessages.set(ref.id, messageId)
      pending.push(ref)
    }
    if (pending.length === 0) return
    logStartup(`私有图片消息 ${messageId} 请求 ${pending.map((ref) => ref.id).join(',')}`)
    for (const ref of pending) {
      this.registerImageTask(ip, messageId, ref, conversationId)
    }
    // 一条 retrieve 列出全部图片，再逐张发 1019；对面会并行推送
    const listMsgId = nextPrivateSeq(Date.now(), (this.privateSeq = (this.privateSeq + 1) >>> 0))
    service.sendRetrieveImages(ip, listMsgId, pending)
    for (const ref of pending) {
      service.sendReverseFileReq(ip, String(ref.id))
    }
    // 2 秒后还没开始收的再单独要一次
    setTimeout(() => {
      for (const ref of pending) {
        const task = this.repos.files.get(`pf${ref.id}`)
        if (task !== null && task.state === 'waiting' && task.received === 0) {
          logStartup(`私有图片 ${ref.id} 2 秒仍未开始，重新请求`)
          const msgId = nextPrivateSeq(Date.now(), (this.privateSeq = (this.privateSeq + 1) >>> 0))
          service.sendRetrieveImages(ip, msgId, [ref])
          service.sendReverseFileReq(ip, String(ref.id))
        }
      }
    }, 2000)
  }

  // 图片还没开始收、也没收完时继续探测
  // 同一张图之前收过，直接用本地文件，不再向对端要
  private useCachedImage(
    ip: string,
    messageId: number,
    ref: PrivateImageRef,
    path: string,
    size: number,
    conversationId?: string
  ): void {
    const peer = this.peerForIp(ip)
    const conversation =
      conversationId === undefined
        ? this.repos.conversations.ensureDirect(peer.key, peer.name)
        : (this.repos.conversations.get(conversationId) ??
          this.repos.conversations.ensureDirect(peer.key, peer.name))
    const fileTaskId = `pf${ref.id}`
    const now = Date.now()
    this.fileLinks.set(fileTaskId, { conversationId: conversation.id, messageId })
    const task: FileTaskInfo = {
      id: fileTaskId,
      messageId,
      conversationId: conversation.id,
      peerKey: peer.key,
      direction: 'in',
      name: basename(path),
      size,
      mtime: 0,
      fileId: String(ref.id),
      packetId: 0,
      path,
      state: 'done',
      received: size,
      error: '',
      createdAt: now,
      updatedAt: now
    }
    this.repos.files.upsert(task)
    this.handleFileUpdate(task)
    logStartup(`图片 ${ref.id} 命中缓存 ${basename(path)}`)
  }

  // 图片没有 X_SEND_FILE 邀请，先登记一条待接收任务，对端连过来才接得住
  private registerImageTask(
    ip: string,
    messageId: number,
    ref: PrivateImageRef,
    conversationId?: string
  ): void {
    const transfer = this.privateFiles
    if (transfer === null) return
    const fileTaskId = `pf${ref.id}`
    if (this.privateIncomingFiles.has(fileTaskId)) return
    const peer = this.peerForIp(ip)
    const saveDir = this.receiveDirFor(peer.key, peer.name)
    mkdirSync(saveDir, { recursive: true })
    const savePath = join(saveDir, `image-${ref.id}.png`)
    const conversation =
      conversationId === undefined
        ? this.repos.conversations.ensureDirect(peer.key, peer.name)
        : (this.repos.conversations.get(conversationId) ??
          this.repos.conversations.ensureDirect(peer.key, peer.name))
    const now = Date.now()
    this.privateFileTasks.set(ref.id, {
      fileTaskId,
      direction: 'in',
      taskId: String(ref.id),
      ip
    })
    this.privateIncomingFiles.set(fileTaskId, {
      taskId: String(ref.id),
      fileId: ref.id,
      ip,
      fileTaskId,
      name: `image-${ref.id}.png`,
      size: 0,
      saveDir,
      savePath,
      peerUserId: this.privateService?.peerUserId(ip) ?? '',
      accepted: true,
      startSignaled: true,
      started: false
    })
    this.fileLinks.set(fileTaskId, { conversationId: conversation.id, messageId })
    transfer.registerIncoming({
      fileId: ref.id,
      name: `image-${ref.id}.png`,
      size: 0,
      savePath,
      saveDir
    })
    const task: FileTaskInfo = {
      id: fileTaskId,
      messageId,
      conversationId: conversation.id,
      peerKey: peer.key,
      direction: 'in',
      name: `image-${ref.id}.png`,
      size: 0,
      mtime: 0,
      fileId: String(ref.id),
      packetId: 0,
      path: savePath,
      state: 'waiting',
      received: 0,
      error: '',
      createdAt: now,
      updatedAt: now
    }
    this.repos.files.upsert(task)
    this.handleFileUpdate(task)
  }

  private handlePrivateStatus(ip: string, msgId: number, status: 'delivered' | 'read'): void {
    debugLog('message', '收到消息状态', { ip, msgId, status })
    const peerKey = this.registry.peerKeyForIp(ip)
    if (peerKey === null) {
      logStartup(`忽略来自 ${ip} 的私有状态：没有对应的联系人`)
      return
    }
    this.handleStatus(peerKey, msgId, status)
  }

  private handlePrivateStatusChange(ip: string, status: number): void {
    const normalized = normalizePeerStatus(status)
    debugLog('presence', '收到在线状态变更', { ip, status, normalized })
    if (normalized === null) return
    this.registry.setPrivatePeerStatus(ip, status)
  }

  private handlePrivateState(ip: string, state: SessionState, profile: RemoteProfile | null): void {
    debugLog('presence', '会话状态变化', {
      ip,
      state,
      userId: profile?.userId ?? '',
      name: profile?.name ?? '',
      ready: this.privateService?.isReady(ip) ?? false,
      peerKey: this.registry.peerKeyForIp(ip)
    })
    if (state === 'ready' && profile !== null) {
      this.upsertPrivatePeer(ip, profile)
      // 对端可能只在收到 X_CHANGE_INFO 时才来取头像，会话就绪后主动广播一次
      this.privateService?.broadcastChangeInfo()
      return
    }
    if (state === 'closed') {
      const service = this.privateService
      // 同一联系人的另一个地址还有就绪会话时不能报下线
      const peerKey = this.registry.peerKeyForIp(ip)
      if (peerKey !== null && service !== null) {
        const otherReady = this.registry
          .ipsForPeer(peerKey)
          .some((address) => address !== ip && service.isReady(address))
        if (otherReady) return
      }
      // 新会话可能已经就绪，旧的关闭事件不能把在线状态改回离线
      if (service?.isReady(ip)) return
      // 通告还新鲜说明对端在线：保持在线并重拨；通告过期才按真正离线处理
      const keepPresence = this.discoveredRecently(ip, 35_000)
      if (!keepPresence) {
        this.discoveredAt.delete(ip)
        this.registry.markPrivatePeerOffline(ip)
      }
      for (const entry of Array.from(this.privateOutstanding.values())) {
        if (entry.ip === ip) {
          this.failPrivateSend(entry)
        }
      }
      if (keepPresence && this.started && this.registry.peerKeyForIp(ip) !== null) {
        this.privateService?.redial(ip)
      }
    }
  }

  // 对端主动退出：发现状态立即作废，不能靠最后一次通告继续显示在线
  private handlePrivatePeerLeft(ip: string): void {
    debugLog('presence', '对端主动退出', { ip })
    this.discoveredAt.delete(ip)
  }

  // 收到对方的发现通告：先按「发现到的人」显示在线，HANDSHAKE 完成后再补资料
  private handlePrivateDiscovered(ip: string, userId: string): void {
    debugLog('presence', '收到发现通告', { ip, userId })
    this.discoveredAt.set(ip, Date.now())
    if (!this.started) return
    this.registry.markPrivatePeerSeen(ip, userId)
    this.safeResolvePeerMac(ip)
  }

  private discoveredRecently(ip: string, windowMs: number): boolean {
    const seen = this.discoveredAt.get(ip) ?? 0
    return seen > 0 && Date.now() - seen < windowMs
  }

  private startPresenceSweep(): void {
    if (this.presenceTimer !== null) return
    this.presenceTimer = setInterval(() => this.expireDiscoveredPresence(), 5000)
    this.presenceTimer.unref()
  }

  private expireDiscoveredPresence(): void {
    const now = Date.now()
    const expired: string[] = []
    for (const [ip, at] of this.discoveredAt) {
      if (now - at < this.discoveryTtlMs) continue
      this.discoveredAt.delete(ip)
      expired.push(ip)
    }
    for (const ip of expired) {
      const peerKey = this.registry.peerKeyForIp(ip)
      const stillOnline =
        peerKey !== null &&
        this.registry
          .ipsForPeer(peerKey)
          .some(
            (address) =>
              address !== ip &&
              (this.privateService?.isReady(address) === true ||
                this.discoveredRecently(address, this.discoveryTtlMs))
          )
      if (stillOnline) continue
      if (this.privateService?.isReady(ip)) continue
      this.registry.markPrivatePeerOffline(ip)
    }
  }

  // 同一联系人历史上可能同时存在按地址和按用户号命名的会话，统一并到当前用户号
  private reconcileConversations(): void {
    const merges = reconcileDirectConversations(this.db)
    for (const merge of merges) {
      this.emit({ type: 'conversation-removed', conversationId: merge.from })
      const conversation = this.repos.conversations.get(merge.to)
      if (conversation !== null) {
        this.emit({ type: 'conversation', conversation })
      }
      logStartup(`合并重复会话 ${merge.from} → ${merge.to}`)
    }
  }

  // 对端可能先发 X_READY 再发 X_HANDSHARK：资料一到就写进联系人表，
  // 否则入站文字会因为没有对应联系人的 IP 映射而被丢弃
  private upsertPrivatePeer(ip: string, profile: RemoteProfile): void {
    const userId = isPrivateUserId(profile.userId) ? profile.userId : ''
    if (userId !== profile.userId && profile.userId !== '') {
      debugLog('presence', '忽略非法私有用户号', {
        ip,
        length: profile.userId.length
      })
    }
    const key = this.registry.upsertPrivatePeer({
      ip,
      userId,
      name: profile.name,
      group: profile.group,
      corporation: profile.corporation,
      department: profile.department,
      sign: profile.sign,
      status: profile.status,
      online: true
    }).key
    // 资料里没有头像就清掉旧记录，避免对方删除头像后仍显示上一次的图
    const previousAvatar = this.repos.peers.get(key)?.avatarMd5 ?? ''
    this.repos.peers.setAvatar(key, profile.avatarId, profile.avatarMd5)
    if (previousAvatar !== profile.avatarMd5) {
      this.emit({ type: 'peers', peers: this.peerList() })
    }
    if (profile.avatarMd5 !== '') {
      this.fetchPeerAvatar(ip, profile.avatarId, profile.avatarMd5)
    }
    if (profile.userId !== '') {
      for (const group of this.repos.groups.list()) {
        if (group.master === profile.userId && group.photoMd5 !== '') {
          this.fetchGroupPhoto(group.id, group.photoMd5)
        }
      }
    }
    this.reconcileConversations()
    this.safeResolvePeerMac(ip)
  }

  // 正在输入：按会话通知界面，界面自己按超时收起
  private handlePrivateTyping(ip: string, type: number): void {
    const peerKey = this.registry.peerKeyForIp(ip)
    if (peerKey === null) return
    const peer = this.repos.peers.get(peerKey)
    const conversation = this.repos.conversations.ensureDirect(
      peerKey,
      peer?.alias || peer?.name || ip
    )
    this.emit({ type: 'typing', conversationId: conversation.id, typing: type === 0 })
  }

  // 对端撤回：找到原消息删掉，留一条「某某撤回了一条消息」的系统提示
  private handlePrivateRecall(ip: string, msgId: number, targetId: string): void {
    void msgId
    const peerKey = this.registry.peerKeyForIp(ip)
    if (peerKey === null) return
    const peer = this.repos.peers.get(peerKey)
    const conversationId = directConversationId(peerKey)
    const message = this.repos.messages.findByPayloadId(conversationId, targetId)
    if (message === null) {
      logStartup(`撤回找不到原消息 会话=${conversationId} 目标=${targetId}`)
      return
    }
    const name = peer?.alias || peer?.name || ip
    this.dropMessage(conversationId, message.id)
    const notice = this.repos.messages.insertIncoming(
      conversationId,
      `${name} 撤回了一条消息`,
      0,
      'system'
    )
    this.repos.conversations.touch(conversationId, Date.now(), 0)
    this.emit({ type: 'message-removed', conversationId, messageId: message.id })
    this.emit({ type: 'message', message: notice })
    this.emitConversation(conversationId)
    logStartup(`对端撤回消息 会话=${conversationId} 目标=${targetId}`)
  }

  // 撤回自己的消息：两分钟内有效，删掉本地消息并通知对端；
  // 网关调用时跳过时间窗口（agent 任务可能跑很久）；群撤回广播给在线成员
  recallMessage(
    conversationId: string,
    messageId: number,
    options: { skipWindow?: boolean } = {}
  ): void {
    const conversation = this.repos.conversations.get(conversationId)
    if (conversation === null) {
      throw new Error('会话不存在')
    }
    const message = this.repos.messages.getMessage(messageId)
    if (message === null || message.direction !== 'out' || message.kind === 'system') {
      throw new Error('只能撤回自己发送的消息')
    }
    if (!options.skipWindow && Date.now() - message.createdAt > RECALL_WINDOW_MS) {
      throw new Error('超过 2 分钟不能撤回')
    }
    if (conversation.kind === 'direct') {
      // 文件/文件夹没有聊天撤回帧，只能在对端开始接收前取消发送
      if (message.kind === 'file') {
        this.recallFileMessage(conversation, message)
        return
      }
      if (message.kind === 'folder') {
        this.recallFolderMessage(conversation, message)
        return
      }
    }
    const payloadId = payloadIdOf(message.meta)
    if (payloadId === '') {
      throw new Error('这条消息不支持撤回')
    }
    // 撤回帧里的 m 要放原消息整段 JSON；图片按原 dt 重建，文字按原消息号重建
    const originalJson = this.originalPayloadJson(message, payloadId)
    const service = this.privateService
    if (service === null) {
      throw new Error('内网通私有会话未就绪，请稍后重试')
    }
    if (conversation.kind === 'group') {
      const groupId = conversationId.startsWith('group:') ? conversationId.slice(6) : ''
      if (groupId === '') {
        throw new Error('会话不存在')
      }
      const selfId = privateUserId(this.settings.get())
      const seq = this.allocatePrivateSeq()
      let sent = 0
      for (const member of this.repos.groups.members(groupId)) {
        if (member.userId === selfId) continue
        const ip = service.peerIpByUserId(member.userId)
        if (ip === null || !service.isReady(ip)) continue
        if (service.sendGroupRecall(ip, groupId, seq, payloadId, originalJson)) {
          sent += 1
        }
      }
      if (sent === 0) {
        throw new Error('群成员都不在线')
      }
      this.dropMessage(conversationId, message.id)
      const notice = this.repos.messages.insertOutgoing(
        conversationId,
        '你撤回了一条消息',
        0,
        'system'
      )
      this.repos.messages.setStatus(notice.id, 'sent')
      this.repos.conversations.touch(conversationId, Date.now(), 0)
      this.emit({ type: 'message-removed', conversationId, messageId: message.id })
      this.emit({ type: 'message', message: notice })
      this.emitConversation(conversationId)
      logStartup(`撤回群消息 群=${groupId} 消息=${messageId} 广播=${sent}`)
      return
    }
    if (conversation.kind !== 'direct' || conversation.peerKey === null) {
      throw new Error('会话不存在')
    }
    const peer = this.repos.peers.get(conversation.peerKey)
    if (peer === null || !service.isReady(peer.ip)) {
      throw new Error('联系人不在线')
    }
    const seq = this.allocatePrivateSeq()
    if (!service.sendRecall(peer.ip, seq, payloadId, originalJson)) {
      throw new Error('内网通私有会话未就绪，请稍后重试')
    }
    this.dropMessage(conversationId, message.id)
    const notice = this.repos.messages.insertOutgoing(
      conversationId,
      '你撤回了一条消息',
      0,
      'system'
    )
    this.repos.messages.setStatus(notice.id, 'sent')
    this.repos.conversations.touch(conversationId, Date.now(), 0)
    this.emit({ type: 'message-removed', conversationId, messageId: message.id })
    this.emit({ type: 'message', message: notice })
    this.emitConversation(conversationId)
    logStartup(`撤回消息 会话=${conversationId} 消息=${messageId}`)
  }

  // 只删本机的一条历史：不通知对端，也不影响正在传输的任务
  deleteMessage(conversationId: string, messageId: number): void {
    const message = this.repos.messages.getMessage(messageId)
    if (message === null || message.conversationId !== conversationId) {
      throw new Error('消息不存在')
    }
    this.dropMessage(conversationId, messageId)
    this.repos.conversations.touch(conversationId, Date.now(), 0)
    this.emit({ type: 'message-removed', conversationId, messageId })
    this.emitConversation(conversationId)
  }

  // 清空本机某个会话的全部历史；对端与磁盘上的文件都不动
  clearConversation(conversationId: string): void {
    const conversation = this.repos.conversations.get(conversationId)
    if (conversation === null) {
      throw new Error('会话不存在')
    }
    this.repos.messages.clear(conversationId)
    this.emit({ type: 'messages-cleared', conversationId })
    this.emitConversation(conversationId)
  }

  // 撤回图片/图文消息时，retrieve.m 需要原消息整段 JSON
  private originalPayloadJson(message: MessageInfo, payloadId: string): string {
    if (message.kind !== 'text') return ''
    try {
      const meta = JSON.parse(message.meta) as { segments?: Array<Record<string, unknown>> }
      const segments = Array.isArray(meta.segments) ? meta.segments : []
      const nodes: PrivateCardNode[] = []
      for (const segment of segments) {
        if (segment.kind === 'text' && typeof segment.text === 'string') {
          nodes.push({ kind: 'text', text: segment.text })
        } else if (segment.kind === 'image' && typeof segment.value === 'string') {
          nodes.push({ kind: 'image', value: segment.value })
        }
      }
      if (nodes.some((node) => node.kind === 'image')) {
        return cardPayloadJson(nodes, payloadId)
      }
    } catch {
      // 旧消息没有 segments，按纯文字重建
    }
    return messagePayloadJson(message.text, payloadId)
  }

  // 私聊文件没有消息号，撤回=在对方接收前取消发送（1010 OP=1）
  private recallFileMessage(conversation: ConversationInfo, message: MessageInfo): void {
    let fileTaskId = ''
    try {
      const meta = JSON.parse(message.meta) as { fileId?: unknown }
      if (typeof meta.fileId === 'string') fileTaskId = meta.fileId
    } catch {
      fileTaskId = ''
    }
    const task = fileTaskId === '' ? null : this.repos.files.get(fileTaskId)
    if (task === null || task.direction !== 'out') {
      throw new Error('这条消息不支持撤回')
    }
    if (task.state !== 'waiting') {
      throw new Error('文件已开始传输，无法撤回')
    }
    if (conversation.kind !== 'direct' || conversation.peerKey === null) {
      throw new Error('会话不存在')
    }
    const peer = this.repos.peers.get(conversation.peerKey)
    if (peer === null || this.privateService === null || !this.privateService.isReady(peer.ip)) {
      throw new Error('联系人不在线')
    }
    this.cancelFile(task.id, { notifyPeer: true })
    this.dropMessage(conversation.id, message.id)
    this.insertRecallNotice(conversation.id)
    logStartup(`撤回文件 会话=${conversation.id} 消息=${message.id}`)
  }

  // 私聊文件夹同样没有消息号：未开始时取消邀请（1014 OP=1），已开始只能停止
  private recallFolderMessage(conversation: ConversationInfo, message: MessageInfo): void {
    let taskId = ''
    let phase = ''
    try {
      const meta = JSON.parse(message.meta) as { taskId?: unknown; phase?: unknown }
      if (typeof meta.taskId === 'string') taskId = meta.taskId
      if (typeof meta.phase === 'string') phase = meta.phase
    } catch {
      taskId = ''
    }
    if (taskId === '' || phase !== 'waiting') {
      throw new Error('文件夹已开始传输，无法撤回')
    }
    if (this.folderOutgoing.get(taskId) === undefined) {
      throw new Error('文件夹已开始传输，无法撤回')
    }
    this.cancelFolder(taskId, { notifyPeer: true, remove: true })
    this.insertRecallNotice(conversation.id)
    logStartup(`撤回文件夹 会话=${conversation.id} 消息=${message.id}`)
  }

  private insertRecallNotice(conversationId: string): void {
    const notice = this.repos.messages.insertOutgoing(
      conversationId,
      '你撤回了一条消息',
      0,
      'system'
    )
    this.repos.messages.setStatus(notice.id, 'sent')
    this.repos.conversations.touch(conversationId, Date.now(), 0)
    this.emit({ type: 'message', message: notice })
    this.emitConversation(conversationId)
  }

  private dropMessage(conversationId: string, messageId: number): void {
    const links = this.fileLinks.get(String(messageId))
    void links
    for (const [id, link] of this.fileLinks) {
      if (link.messageId === messageId && link.conversationId === conversationId) {
        this.fileLinks.delete(id)
      }
    }
    this.repos.messages.deleteMessage(messageId)
  }

  // 就绪报文带对端用户号：联系人改成用户标识后再核对群资料
  private handlePrivateReady(ip: string, userId: string): void {
    debugLog('presence', '对端握手就绪', { ip, userId })
    const validUserId = isPrivateUserId(userId) ? userId : ''
    if (validUserId !== '') {
      this.registry.assignUserId(ip, validUserId)
    }
    this.imageCardReadyAt.set(ip, Date.now())
    this.flushQueuedMessages(ip)
    const readyId = validUserId || this.registry.peerKeyForIp(ip)
    if (readyId !== null && readyId !== '') {
      this.emitGateway({ kind: 'peer-ready', protocolId: readyId })
    }
    this.reconcileGroups(ip, validUserId)
  }

  // 对端上线：把离线期间排队的消息按顺序补发
  private flushQueuedMessages(ip: string): void {
    const service = this.privateService
    if (service === null || !service.isReady(ip)) return
    const peerKey = this.registry.peerKeyForIp(ip)
    if (peerKey === null) return
    const conversationId = directConversationId(peerKey)
    // 在线防抖窗口内排着的图片卡片，上线补发不再等待
    this.flushPendingImageCards(ip)
    const queued = this.repos.messages.queued(conversationId)
    for (const message of queued) {
      let meta: Record<string, unknown>
      try {
        meta = JSON.parse(message.meta) as Record<string, unknown>
      } catch {
        meta = {}
      }
      const segments = Array.isArray(meta.segments)
        ? (meta.segments as Array<{ kind?: string; value?: string; text?: string }>)
        : []
      if (segments.some((part) => part.kind === 'image')) {
        if (!this.flushQueuedImage(message, ip, meta, segments)) break
        continue
      }
      if (message.kind === 'file') {
        if (!this.flushQueuedFile(message, ip)) break
        continue
      }
      const msgId = this.allocatePrivateSeq()
      const payloadId = payloadIdOf(message.meta)
      const requestReceipt =
        this.settings.get().messages.requestReadReceipts && meta.readReceiptRequested !== false
      if (
        !service.sendText(
          ip,
          msgId,
          message.text,
          payloadId === '' ? undefined : payloadId,
          requestReceipt
        )
      ) {
        break
      }
      this.repos.messages.setRemoteSeq(message.id, msgId)
      this.repos.messages.setStatus(message.id, 'sending')
      this.trackPrivateSend(ip, conversationId, msgId)
      const updated = this.repos.messages.getMessage(message.id)
      if (updated !== null) {
        this.emit({ type: 'message', message: updated })
      }
    }
    if (queued.length > 0) {
      logStartup(`补发离线消息 ${queued.length} 条 → ${ip}`)
    }
  }

  // 在线图片先等 2 秒防抖再发卡片；窗口内对端掉线就留到下次上线补发
  private scheduleImageCardFlush(ip: string, readyAt: number): void {
    const existing = this.imageCardTimers.get(ip)
    if (existing !== undefined) clearTimeout(existing)
    const delay = Math.max(0, readyAt + IMAGE_CARD_DEBOUNCE_MS - Date.now())
    const timer = setTimeout(() => {
      this.imageCardTimers.delete(ip)
      if (this.privateService?.isReady(ip) !== true) {
        // 防抖窗口内对端掉线：退回等待对方上线，卡片留到下次就绪补发
        for (const [messageId, targetIp] of this.pendingImageCards) {
          if (targetIp !== ip) continue
          this.repos.messages.setStatus(messageId, 'queued')
          const message = this.repos.messages.getMessage(messageId)
          if (message !== null) this.emit({ type: 'message', message })
        }
        return
      }
      this.flushPendingImageCards(ip)
    }, delay)
    timer.unref()
    this.imageCardTimers.set(ip, timer)
  }

  // 把该对端等防抖的图片卡片一次性补发出去
  private flushPendingImageCards(ip: string): void {
    const timer = this.imageCardTimers.get(ip)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.imageCardTimers.delete(ip)
    }
    for (const [messageId, targetIp] of [...this.pendingImageCards]) {
      if (targetIp !== ip) continue
      this.pendingImageCards.delete(messageId)
      const message = this.repos.messages.getMessage(messageId)
      if (message === null) continue
      let meta: Record<string, unknown>
      try {
        meta = JSON.parse(message.meta) as Record<string, unknown>
      } catch {
        continue
      }
      const segments = Array.isArray(meta.segments)
        ? (meta.segments as Array<{ kind?: string; value?: string; text?: string }>)
        : []
      this.flushQueuedImage(message, ip, meta, segments)
    }
  }

  // 补发离线图片：重新登记文件通道与图片推送映射，再发一次卡片
  private flushQueuedImage(
    message: MessageInfo,
    ip: string,
    meta: Record<string, unknown>,
    segments: Array<{ kind?: string; value?: string; text?: string }>
  ): boolean {
    const service = this.privateService
    const transfer = this.privateFiles
    if (service === null || transfer === null) return false
    const images = segments.filter((part) => part.kind === 'image' && part.value !== undefined)
    const text = segments
      .filter((part) => part.kind === 'text')
      .map((part) => part.text ?? '')
      .join('')
    const fileIds = Array.isArray(meta.files) ? (meta.files as string[]) : []
    if (images.length === 0 || fileIds.length === 0) return false
    for (const [index, fileTaskId] of fileIds.entries()) {
      const task = this.repos.files.get(fileTaskId)
      const value = images[index]?.value
      if (task === undefined || task === null || value === undefined) continue
      const fileId = Number(task.fileId)
      transfer.registerOutgoing({ fileId, path: task.path, size: task.size, window: value })
      const taskId = this.nextPrivateTaskId(ip)
      this.privateFileTasks.set(fileId, { fileTaskId: task.id, direction: 'out', taskId, ip })
      this.privateImagePushes.set(fileId, [{ ip, taskId }])
    }
    const msgId = this.allocatePrivateSeq()
    const payloadId = payloadIdOf(message.meta)
    service.sendImageCard(
      ip,
      msgId,
      images.map((part) => part.value ?? ''),
      text,
      payloadId
    )
    this.repos.messages.setRemoteSeq(message.id, msgId)
    this.repos.messages.setStatus(message.id, 'sending')
    const updated = this.repos.messages.getMessage(message.id)
    if (updated !== null) {
      this.emit({ type: 'message', message: updated })
    }
    return true
  }

  // 补发离线文件：重建发送任务并重新发邀请，对端接受后走正常文件通道
  private flushQueuedFile(message: MessageInfo, ip: string): boolean {
    const service = this.privateService
    const transfer = this.privateFiles
    if (service === null || transfer === null) return false
    let fileTaskId = ''
    try {
      const meta = JSON.parse(message.meta) as { fileId?: unknown }
      if (typeof meta.fileId === 'string') fileTaskId = meta.fileId
    } catch {
      return false
    }
    const task = fileTaskId === '' ? null : this.repos.files.get(fileTaskId)
    if (task === null || task.state !== 'waiting') return false
    if (!existsSync(task.path)) {
      this.repos.messages.setStatus(message.id, 'failed')
      return true
    }
    const fileId = Number(task.fileId)
    transfer.registerOutgoing({ fileId, path: task.path, size: task.size })
    const taskId = this.nextPrivateTaskId(ip)
    this.privateFileTasks.set(fileId, { fileTaskId: task.id, direction: 'out', taskId, ip })
    const offer = {
      taskId,
      fileId,
      name: task.path,
      size: task.size,
      lastModify: fileTimeFromMs(task.mtime * 1000)
    }
    if (!service.sendFileOffer(ip, offer)) return false
    service.sendOperateSendFile(ip, taskId, 2)
    this.repos.messages.setStatus(message.id, 'waiting')
    const updated = this.repos.messages.getMessage(message.id)
    if (updated !== null) {
      this.emit({ type: 'message', message: updated })
    }
    return true
  }

  // 联系人从地址改成用户标识时，把联系人、会话、消息与文件任务一起改名
  private handlePeerKeyChanged(from: string, to: string): void {
    try {
      renamePeerKey(this.db, from, to)
      this.db.prepare('UPDATE peers SET user = ? WHERE key = ?').run(to, to)
      logStartup(`联系人改名 ${from} -> ${to}`)
      // 旧会话在 renamePeerKey 里被改名或并入目标；界面必须收到旧编号的移除事件，
      // 否则会留下一条找不到联系人的会话，状态显示成离线
      this.emit({ type: 'conversation-removed', conversationId: directConversationId(from) })
      const conversation = this.repos.conversations.get(directConversationId(to))
      if (conversation !== null) {
        this.emit({ type: 'conversation', conversation })
      }
    } catch (error) {
      logStartup(`联系人改名失败 ${from} -> ${to}: ${(error as Error).message}`)
    }
  }

  private peerForIp(ip: string): { key: string; name: string } {
    const key = this.registry.peerKeyForIp(ip) ?? `${ip}|${ip}`
    const peer = this.repos.peers.get(key)
    return { key, name: peer?.alias || peer?.name || ip }
  }

  private receiveDirFor(peerKey: string, peerName: string): string {
    return receiveFolder(
      this.receiveDir,
      this.settings.get().files.receiveLayout,
      peerKey,
      peerName
    )
  }

  private lastDialogDir(): string | undefined {
    const dir = this.settings.get().files.lastDialogDir
    return dir.trim() !== '' && existsSync(dir) ? dir : undefined
  }

  private rememberDialogDir(dir: string): void {
    if (dir === '' || !existsSync(dir)) return
    if (this.settings.get().files.lastDialogDir === dir) return
    this.settings.update({ files: { lastDialogDir: dir } })
  }

  // 对端发来 X_SEND_FILE：登记一条待接收任务，按自动接收设置决定是否立即连过去
  private handlePrivateFileOffer(ip: string, offer: PrivateFileOffer): void {
    const name = sanitizeFileName(offer.name)
    if (name === '' || offer.size < 0) {
      logStartup(`私有文件邀请无效: ${offer.name}`)
      return
    }
    const existing = this.privateFileTasks.get(offer.fileId)
    if (existing !== undefined) {
      const incoming = this.privateIncomingFiles.get(existing.fileTaskId)
      if (incoming === undefined) {
        logStartup(`私有文件邀请重复，忽略 ${offer.fileId}`)
        return
      }
      // 图片先建了占位任务，这里用邀请里的真实大小和文件名补全
      incoming.size = offer.size
      this.acceptPrivateFile(incoming)
      return
    }
    const peer = this.peerForIp(ip)
    const saveDir = this.receiveDirFor(peer.key, peer.name)
    mkdirSync(saveDir, { recursive: true })
    const reserved = new Set(
      Array.from(this.privateIncomingFiles.values()).map((item) => basename(item.savePath))
    )
    const fileName = uniqueName(saveDir, name, (candidate) => reserved.has(candidate))
    const savePath = join(saveDir, fileName)
    const fileTaskId = `pf${offer.fileId}`
    this.privateFileTasks.set(offer.fileId, {
      fileTaskId,
      direction: 'in',
      taskId: offer.taskId,
      ip
    })
    this.privateIncomingFiles.set(fileTaskId, {
      taskId: offer.taskId,
      fileId: offer.fileId,
      ip,
      fileTaskId,
      name: fileName,
      size: offer.size,
      saveDir,
      savePath,
      peerUserId: this.privateService?.peerUserId(ip) ?? '',
      accepted: false,
      startSignaled: false,
      started: false
    })
    const conversation = this.repos.conversations.ensureDirect(peer.key, peer.name)
    const now = Date.now()
    const imageMessageId = this.privateImageMessages.get(offer.fileId)
    const task: FileTaskInfo = {
      id: fileTaskId,
      messageId: imageMessageId ?? null,
      conversationId: conversation.id,
      peerKey: peer.key,
      direction: 'in',
      name: fileName,
      size: offer.size,
      mtime: 0,
      fileId: String(offer.fileId),
      packetId: 0,
      path: savePath,
      state: 'offered',
      received: 0,
      error: '',
      createdAt: now,
      updatedAt: now
    }
    if (imageMessageId !== undefined) {
      // 图片文件不单独出一条文件卡片，挂到引用它的那条消息上
      this.fileLinks.set(fileTaskId, { conversationId: conversation.id, messageId: imageMessageId })
      this.privateImageMessages.delete(offer.fileId)
    }
    this.repos.files.upsert(task)
    this.handleFileUpdate(task)
    const settings = this.settings.get()
    if (settings.files.autoAccept) {
      this.acceptFile(fileTaskId)
    }
  }

  // 对端的 1011 是“我开始接收了”，不是接收完成；完成以本端发送结束或 1012 进度为准
  private handlePrivateFileOperate(_ip: string, cmd: number, taskId: string, op: number): void {
    const entry = this.findPrivateFileByTaskId(taskId)
    if (entry === null) return
    logStartup(`私有文件操作 任务=${taskId} 命令=${cmd} OP=${op}`)
    const task = this.repos.files.get(entry.fileTaskId)
    if (cmd === 1011) {
      if (op !== 2) {
        // 接收方拒绝或取消：停止本端发送，不再等连接
        if (task !== null && task.direction === 'out') {
          this.cancelFile(entry.fileTaskId, { notifyPeer: false, peerStopped: true })
        }
        return
      }
      if (task !== null && task.direction === 'out' && task.state === 'waiting') {
        this.updatePrivateFileTask(entry.fileTaskId, 'transferring', task.received, '')
      }
      return
    }
    if (cmd !== 1010) return
    if (op !== 2) {
      // 发送方取消：还没开始接收就是撤回，气泡直接消失；已经开始则保留为“对方已停止”
      if (task !== null && task.direction === 'in') {
        if (task.state === 'waiting' && task.messageId !== null) {
          this.privateFileTasks.delete(Number(task.fileId))
          this.privateIncomingFiles.delete(entry.fileTaskId)
          this.dropMessage(task.conversationId, task.messageId)
          logStartup(`对方撤回文件 ${task.name}`)
          return
        }
        this.cancelFile(entry.fileTaskId, { notifyPeer: false, peerStopped: true })
      }
      return
    }
    if (task === null || task.direction !== 'in') return
    const incoming = this.privateIncomingFiles.get(entry.fileTaskId)
    if (incoming === undefined) return
    // 真实客户端在对端宣布开始之后才建立 TCP，提前连会被拒绝
    incoming.startSignaled = true
    if (incoming.accepted) {
      this.startPrivateReceive(incoming)
    }
  }

  private findPrivateFileByTaskId(taskId: string): { fileTaskId: string } | null {
    for (const entry of this.privateFileTasks.values()) {
      if (entry.taskId === taskId) return { fileTaskId: entry.fileTaskId }
    }
    return null
  }

  private handlePrivateFileRemoteProgress(
    _ip: string,
    taskId: string,
    totalSize: number,
    recvdSize: number
  ): void {
    debugLog('file', '收到对方接收进度', {
      taskId,
      totalSize,
      recvdSize
    })
    const entry = this.findPrivateFileByTaskId(taskId)
    if (entry === null) return
    const task = this.repos.files.get(entry.fileTaskId)
    if (task === null || task.direction !== 'out') return
    // 完成判定以本端文件大小为准；对端的 1012 进度会抖动，只取更大值，
    // 避免接收方上报回退时界面进度条来回跳
    const received = monotonicProgress(task.received, recvdSize, task.size)
    const total = task.size > 0 ? task.size : totalSize
    this.updatePrivateFileTask(
      entry.fileTaskId,
      received >= total ? 'done' : 'transferring',
      received,
      ''
    )
  }

  // 接收方直连不通时会发 1019，让发送方反过来连它的反向端口
  private handlePrivateFileReverse(ip: string, taskId: string): void {
    const entry = this.findPrivateFileByTaskId(taskId)
    let fileTaskId: string
    let fileId: number
    if (entry !== null) {
      const fileTask = this.repos.files.get(entry.fileTaskId)
      if (fileTask === null || fileTask.direction !== 'out') return
      fileTaskId = entry.fileTaskId
      fileId = Number(fileTask.fileId)
    } else {
      // 群图片按每个成员独立的任务号匹配；原生客户端也可能用文件号本身请求
      const matched = matchImageReverse(
        this.privateImagePushes,
        ip,
        taskId,
        this.privateReverseStarted
      )
      if (matched === null) return
      fileId = matched
      fileTaskId = `pf${fileId}`
    }
    const reverseKey = `${fileId}:${ip}`
    if (this.privateReverseStarted.has(reverseKey)) return
    const transfer = this.privateFiles
    const service = this.privateService
    if (transfer === null || service === null) return
    const reversePort = service.peerReversePort(ip)
    if (reversePort <= 0) {
      this.updatePrivateFileTask(fileTaskId, 'failed', 0, '对端没有公布反向文件端口')
      return
    }
    this.privateReverseStarted.add(reverseKey)
    logStartup(`私有文件通道改用反向连接 ${ip}:${reversePort}（文件 ${fileId}）`)
    void this.sendReverseImage(transfer, ip, reversePort, fileId)
      .catch((error: unknown) => {
        logStartup(
          'private file reverse send failed: ' +
            (error instanceof Error ? error.message : String(error))
        )
      })
      .finally(() => {
        this.privateReverseStarted.delete(reverseKey)
      })
  }

  // 对端的反向监听端口偶尔还没就绪，连接被拒绝时重试几次；此时还没写数据，重发是安全的
  private async sendReverseImage(
    transfer: PrivateFileTransfer,
    ip: string,
    port: number,
    fileId: number
  ): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await transfer.sendReverse(ip, port, fileId)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ECONNREFUSED' || attempt >= 3) throw error
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
    }
  }

  // 群文件发送：同一文件号的多个连接按对端用户或地址区分成员，状态写进消息 meta
  private handleGroupFileSendProgress(
    session: OutgoingGroupFile,
    received: number,
    connection: PrivateTransferConnection
  ): void {
    const member = resolveGroupFileMember(session.targets, connection)
    const now = Date.now()
    const progressKey = `${session.fileId}:${member.key}`
    if (now - (this.groupFileProgressAt.get(progressKey) ?? 0) < 200) return
    this.groupFileProgressAt.set(progressKey, now)
    this.updateGroupFileMember(session, {
      key: member.key,
      userId: member.userId,
      name: member.name,
      ip: member.ip,
      state: 'transferring',
      received,
      at: now
    })
  }

  private handleGroupFileSendDone(
    session: OutgoingGroupFile,
    connection: PrivateTransferConnection
  ): void {
    const member = resolveGroupFileMember(session.targets, connection)
    this.groupFileProgressAt.delete(`${session.fileId}:${member.key}`)
    const nextMeta = this.updateGroupFileMember(session, {
      key: member.key,
      userId: member.userId,
      name: member.name,
      ip: member.ip,
      state: 'done',
      received: session.size,
      at: Date.now()
    })
    logStartup(`群文件发送完成 ${session.name} 成员=${member.name}`)
    this.settleGroupFileProgress(session, nextMeta)
  }

  private handleGroupFileSendError(
    session: OutgoingGroupFile,
    error: Error,
    connection: PrivateTransferConnection
  ): void {
    const member = resolveGroupFileMember(session.targets, connection)
    this.groupFileProgressAt.delete(`${session.fileId}:${member.key}`)
    const nextMeta = this.updateGroupFileMember(session, {
      key: member.key,
      userId: member.userId,
      name: member.name,
      ip: member.ip,
      state: 'failed',
      error: error.message,
      at: Date.now()
    })
    logStartup(`群文件发送失败 ${session.name} 成员=${member.name}：${error.message}`)
    this.settleGroupFileProgress(session, nextMeta)
  }

  private updateGroupFileMember(session: OutgoingGroupFile, update: GroupFileMemberUpdate): string {
    const message = this.repos.messages.getMessage(session.messageId)
    if (message === null) return ''
    return this.applyGroupFileMember(message, update)
  }

  private applyGroupFileMember(message: MessageInfo, update: GroupFileMemberUpdate): string {
    const next = applyGroupFileMemberResult(message, update)
    if (next.meta === message.meta && next.status === message.status) return next.meta
    this.repos.messages.setMeta(message.id, next.meta)
    if (next.status !== message.status) {
      this.repos.messages.setStatus(message.id, next.status)
    }
    this.emit({ type: 'message', message: { ...message, meta: next.meta, status: next.status } })
    return next.meta
  }

  // 所有目标都已有终态后只清理进度节流记录；共享源与 groupShares 同生命周期，留到群移除或停止服务
  private settleGroupFileProgress(session: OutgoingGroupFile, meta: string): void {
    const results = groupFileMemberResults(meta)
    if (results.length === 0) return
    if (results.some((item) => item.state === 'pending' || item.state === 'transferring')) return
    this.clearGroupFileProgress(session.fileId)
  }

  private clearGroupFileProgress(fileId: number): void {
    const prefix = `${fileId}:`
    for (const key of [...this.groupFileProgressAt.keys()]) {
      if (key.startsWith(prefix)) this.groupFileProgressAt.delete(key)
    }
  }

  // 进度落库与推送界面按 200 毫秒节流：每个 32 KB 都写一次会把吞吐压住
  private handlePrivateFileProgress(
    fileId: number,
    received: number,
    connection: PrivateTransferConnection
  ): void {
    const entry = this.privateFileTasks.get(fileId)
    if (entry === undefined) {
      const groupFile = this.groupFileTransfers.get(fileId)
      if (groupFile !== undefined) this.handleGroupFileSendProgress(groupFile, received, connection)
      return
    }
    const now = Date.now()
    if (now - (this.progressReportedAt.get(fileId) ?? 0) < 200) return
    this.progressReportedAt.set(fileId, now)
    const task = this.repos.files.get(entry.fileTaskId)
    if (task === null) return
    // 本端发送进度与对端 1012 进度会交替写同一个任务，而内网通上报的接收
    // 进度会抖动；统一取最大值，进度条只前进不后退
    const advanced = monotonicProgress(task.received, received, task.size)
    const next: FileTaskInfo = {
      ...task,
      state: 'transferring',
      received: advanced,
      // 已知大小由 monotonicProgress 封顶；图片的 size 初始为 0，用已收进度补上
      size: task.size > 0 ? task.size : advanced,
      updatedAt: Date.now()
    }
    this.repos.files.upsert(next)
    this.emit({ type: 'file', file: next })
    // 接收方按协议把进度回给发送方，真实内网通客户端才会显示发送进度
    if (entry.direction === 'in' && next.size > 0) {
      const started = this.progressStartedAt.get(fileId) ?? now
      if (!this.progressStartedAt.has(fileId)) this.progressStartedAt.set(fileId, started)
      if (now - (this.remoteProgressAt.get(fileId) ?? 0) >= 500) {
        this.remoteProgressAt.set(fileId, now)
        this.privateService?.sendProgressRecvFile(
          entry.ip,
          entry.taskId,
          next.size,
          advanced,
          transferSpeedText(advanced, next.size, now - started)
        )
        debugLog('file', '回报接收进度', {
          taskId: entry.taskId,
          ip: entry.ip,
          total: next.size,
          received: advanced
        })
      }
    }
  }

  private handlePrivateFileDone(
    fileId: number,
    path: string,
    connection?: PrivateTransferConnection
  ): void {
    const entry = this.privateFileTasks.get(fileId)
    if (entry === undefined) {
      const groupFile = connection === undefined ? undefined : this.groupFileTransfers.get(fileId)
      if (groupFile !== undefined && connection !== undefined) {
        this.handleGroupFileSendDone(groupFile, connection)
      }
      return
    }
    this.progressReportedAt.delete(fileId)
    this.progressStartedAt.delete(fileId)
    this.remoteProgressAt.delete(fileId)
    logStartup(`私有文件${entry.direction === 'in' ? '接收' : '发送'}完成 ${fileId}（${path}）`)
    const task = this.repos.files.get(entry.fileTaskId)
    if (task === null) return
    const saved = entry.direction === 'in' ? this.normalizeReceivedImage(path) : path
    if (entry.direction === 'in') {
      const md5 = this.privateImageMd5.get(fileId)
      if (md5 !== undefined) {
        try {
          this.repos.images.put(md5, saved, statSync(saved).size)
        } catch (error) {
          logStartup(`图片缓存写入失败：${(error as Error).message}`)
        }
        this.privateImageMd5.delete(fileId)
      }
    }
    const total = Math.max(task.size, task.received)
    if (entry.direction === 'in') {
      this.privateService?.sendOperateRecvFile(entry.ip, entry.taskId, 2)
      this.privateService?.sendProgressRecvFile(entry.ip, entry.taskId, total, total)
    }
    this.updatePrivateFileTask(
      entry.fileTaskId,
      'done',
      Math.max(task.size, task.received),
      '',
      saved
    )
    if (entry.direction === 'in') {
      this.emitGatewayImageIn(task, saved, entry.ip)
    }
    this.privateFileTasks.delete(fileId)
  }

  // 把落盘的入站图片交给网关（仅图片文件，普通文件不推）
  private emitGatewayImageIn(task: FileTaskInfo, path: string, ip: string): void {
    if (task.messageId === null || task.messageId <= 0 || !isImagePath(path)) return
    let size: number
    let sha256: string
    try {
      size = statSync(path).size
      sha256 = createHash('sha256').update(readFileSync(path)).digest('hex')
    } catch (error) {
      logStartup(`网关图片读取失败：${(error as Error).message}`)
      return
    }
    const conversation = this.repos.conversations.get(task.conversationId)
    if (conversation === null) return
    const senderId =
      conversation.kind === 'direct'
        ? (conversation.peerKey ?? '')
        : (this.privateService?.peerUserId(ip) ?? '')
    const peer = senderId === '' ? null : this.repos.peers.get(senderId)
    this.emitGateway({
      kind: 'image-in',
      imMessageId: task.messageId,
      conversationId: conversation.id,
      conversationType: conversation.kind === 'group' ? 'group' : 'private',
      sender: {
        protocolId: senderId,
        username: peer?.user || senderId,
        displayName: peer?.alias || peer?.name || senderId,
        hostname: peer?.host ?? ''
      },
      path,
      name: basename(path),
      mimeType: imageMimeOf(basename(path)),
      size,
      sha256,
      timestamp: this.repos.messages.getMessage(task.messageId)?.createdAt ?? Date.now()
    })
  }

  // 收到的图片存成 image-<编号>.png；按文件头把扩展名改回真实格式，GIF 才能动
  private normalizeReceivedImage(path: string): string {
    if (!path.toLowerCase().endsWith('.png') || !existsSync(path)) return path
    let handle: number | null = null
    try {
      handle = openSync(path, 'r')
      const header = Buffer.alloc(12)
      const read = readSync(handle, header, 0, 12, 0)
      const extension = imageExtensionFromMagic(header.subarray(0, read))
      if (extension === '' || extension === 'png') return path
      const dir = dirname(path)
      const target = join(dir, uniqueName(dir, basename(path).replace(/\.png$/i, `.${extension}`)))
      renameSync(path, target)
      logStartup(`图片格式 ${extension}，改存为 ${basename(target)}`)
      return target
    } catch (error) {
      logStartup(`图片扩展名还原失败：${(error as Error).message}`)
      return path
    } finally {
      if (handle !== null) closeSync(handle)
    }
  }

  private handlePrivateFileError(
    fileId: number,
    error: Error,
    connection: PrivateTransferConnection
  ): void {
    const entry = this.privateFileTasks.get(fileId)
    if (entry === undefined) {
      const groupFile = this.groupFileTransfers.get(fileId)
      if (groupFile !== undefined) this.handleGroupFileSendError(groupFile, error, connection)
      return
    }
    logStartup(`私有文件失败 ${fileId}: ${error.message}`)
    errorLog('file', '私有文件传输失败', { fileId, message: error.message })
    this.progressReportedAt.delete(fileId)
    this.progressStartedAt.delete(fileId)
    this.remoteProgressAt.delete(fileId)
    this.updatePrivateFileTask(entry.fileTaskId, 'failed', 0, error.message)
    this.privateFileTasks.delete(fileId)
  }

  private updatePrivateFileTask(
    id: string,
    state: FileTaskInfo['state'],
    received: number,
    error: string,
    path?: string
  ): void {
    const task = this.repos.files.get(id)
    if (task === null) return
    const next: FileTaskInfo = {
      ...task,
      state,
      received,
      error,
      path: path === undefined ? task.path : path,
      updatedAt: Date.now()
    }
    this.repos.files.upsert(next)
    this.emit({ type: 'file', file: next })
    // 文件完成或失败时同步消息状态，避免卡片显示已发送、气泡下方还停在发送中
    if (task.messageId !== null) {
      const status =
        state === 'done'
          ? 'sent'
          : state === 'canceled'
            ? 'canceled'
            : state === 'failed' || state === 'rejected'
              ? 'failed'
              : state === 'transferring' && task.direction === 'out'
                ? 'sending'
                : null
      if (status !== null) {
        const message = this.repos.messages.getMessage(task.messageId)
        if (message !== null && message.status !== status) {
          this.repos.messages.setStatus(task.messageId, status)
          this.emit({ type: 'message', message: { ...message, status } })
        }
      }
    }
  }

  private emitConversation(id: string): void {
    const conversation = this.repos.conversations.get(id)
    if (conversation !== null) {
      this.emit({ type: 'conversation', conversation })
    }
  }

  private emit(event: AppEvent): void {
    this.logDebugEvent(event)
    // 广播给所有窗口：主窗口、通知弹窗窗口、悬停列表窗口都订阅同一事件流
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send(IPC.event, event)
    }
  }

  // 事件是界面状态变化的唯一来源，调试日志记录每次结构变化的关键字段
  private logDebugEvent(event: AppEvent): void {
    switch (event.type) {
      case 'peers': {
        // 联系人风暴时最多每秒记一条，避免调试日志本身拖慢主进程
        const now = Date.now()
        if (now - this.lastPeersDebugAt < 1000) return
        this.lastPeersDebugAt = now
        const online = event.peers.filter((peer) => peer.online)
        debugLog('peers', '联系人列表更新', {
          total: event.peers.length,
          online: online.length,
          onlinePeers: online
            .slice(0, 50)
            .map((peer) => ({ key: peer.key, ip: peer.ip, ready: peer.ready }))
        })
        break
      }
      case 'conversation':
        debugLog('conversation', '会话更新', {
          id: event.conversation.id,
          title: event.conversation.title,
          unread: event.conversation.unread,
          lastMessageAt: event.conversation.lastMessageAt
        })
        break
      case 'conversation-removed':
        debugLog('conversation', '会话移除', event.conversationId)
        break
      case 'message':
        debugLog('message', '消息事件', {
          id: event.message.id,
          conversationId: event.message.conversationId,
          direction: event.message.direction,
          kind: event.message.kind,
          status: event.message.status,
          textLength: event.message.text.length
        })
        break
      case 'message-removed':
        debugLog('message', '消息移除', {
          conversationId: event.conversationId,
          messageId: event.messageId
        })
        break
      case 'group':
        debugLog('group', '群更新', {
          id: event.group.id,
          name: event.group.name,
          members: event.group.members.length,
          master: event.group.master
        })
        break
      case 'file': {
        const previous = this.debugFileStates.get(event.file.id)
        if (previous === event.file.state) return
        this.debugFileStates.set(event.file.id, event.file.state)
        debugLog('file', '文件任务状态', {
          id: event.file.id,
          name: event.file.name,
          direction: event.file.direction,
          state: event.file.state,
          size: event.file.size,
          received: event.file.received,
          error: event.file.error
        })
        break
      }
      case 'staged':
        debugLog('staged', '待发区更新', {
          conversationId: event.conversationId,
          count: event.attachments.length,
          names: event.attachments.slice(0, 20).map((item) => item.name)
        })
        break
      case 'settings':
        debugLog('settings', '设置事件', event.settings.general)
        break
      case 'local-status':
        debugLog('presence', '本机状态', event.status)
        break
      case 'typing':
        break
    }
  }

  private unreadTotal(): number {
    return this.repos.conversations
      .list()
      .reduce((total, conversation) => total + conversation.unread, 0)
  }
}
