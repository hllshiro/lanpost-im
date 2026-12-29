<script setup lang="ts">
import { computed } from 'vue'
import { Check, CheckCheck, CircleAlert, FileText, Folder, LoaderCircle } from '@lucide/vue'
import type { FileTaskInfo, MessageInfo } from '../../../shared/domain'
import { groupFileMemberResults, type GroupFileMemberResult } from '../../../shared/group-file'
import { formatClock, formatSize, outgoingStatusDisplay } from '../utils/format'
import { errorMessage } from '../utils/errors'
import { emotionByKey, emotionUrl } from '../utils/emotion'
import { useAppStore } from '../stores/app'
import { avatarUrl } from '../utils/avatar'
import FileCard from './FileCard.vue'

const props = defineProps<{
  message: MessageInfo
  own: boolean
  showTime: boolean
  files: FileTaskInfo[]
  ownInitial: string
  otherInitial: string
  avatarMd5?: string
  group: boolean
  // 历史窗口跳过来时短暂高亮
  flash?: boolean
}>()

const store = useAppStore()

// 自己两分钟内发出的消息可以撤回，私聊和群一致；文件/文件夹要在对方开始接收前
const recallable = computed(() => {
  if (!props.own || props.message.kind === 'system') return false
  if (Date.now() - props.message.createdAt > 2 * 60 * 1000) return false
  try {
    const meta = JSON.parse(props.message.meta) as Record<string, unknown>
    if (typeof meta.nwtPayloadId === 'string' && meta.nwtPayloadId !== '') return true
    if (props.message.kind === 'file' && typeof meta.fileId === 'string') {
      const task = props.files.find((file) => file.id === meta.fileId)
      return task !== undefined && task.state === 'waiting'
    }
    if (props.message.kind === 'folder') {
      return meta.source === 'private-folder' && meta.phase === 'waiting'
    }
    return false
  } catch {
    return false
  }
})

const isGroupMessage = computed(() => props.message.conversationId.startsWith('group:'))

function receiptRequested(message: MessageInfo): boolean {
  try {
    const meta = JSON.parse(message.meta) as Record<string, unknown>
    return meta.readReceiptRequested !== false
  } catch {
    return true
  }
}

const statusDisplay = computed(() =>
  outgoingStatusDisplay(props.message.status, {
    group: isGroupMessage.value,
    requestReadReceipts: store.requestReadReceipts,
    receiptRequested: receiptRequested(props.message)
  })
)

const statusIcon = computed(() => {
  switch (statusDisplay.value.status) {
    case 'waiting':
    case 'sending':
      return LoaderCircle
    case 'failed':
    case 'canceled':
      return CircleAlert
    case 'delivered':
      return isGroupMessage.value ? CheckCheck : Check
    case 'read':
      return CheckCheck
    default:
      return Check
  }
})

const statusClass = computed(() => {
  if (statusDisplay.value.status === 'failed') return 'failed'
  if (statusDisplay.value.status === 'read') return 'read'
  return ''
})

// 群消息状态保持原样；私聊按已读回执开关只显示送达状态或未读/已读状态
const showStatus = computed(() => {
  if (!props.own) return false
  return statusDisplay.value.visible
})
const statusText = computed(() => statusDisplay.value.label)

const emit = defineEmits<{
  preview: [file: FileTaskInfo]
  menu: [file: FileTaskInfo, event: MouseEvent]
  'message-menu': [message: MessageInfo, event: MouseEvent, canRecall: boolean]
}>()

function previewImage(file: FileTaskInfo): void {
  emit('preview', file)
}

function openImageMenu(file: FileTaskInfo, event: MouseEvent): void {
  // 图片有独立的右键菜单，不要再冒泡到整条消息的菜单
  event.stopPropagation()
  emit('menu', file, event)
}

function openMessageMenu(event: MouseEvent): void {
  emit('message-menu', props.message, event, recallable.value)
}

const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|bmp|webp|avif|tiff?)$/i

type RenderPart =
  | { kind: 'text'; text: string }
  | { kind: 'image'; url: string; file: FileTaskInfo }
  | { kind: 'sticker'; url: string; tips: string }

// dt 里文字与图片按原顺序排版；没有 segments 的老消息走后面的单图逻辑
const renderParts = computed<RenderPart[]>(() => {
  let meta: Record<string, unknown>
  try {
    meta = JSON.parse(props.message.meta) as Record<string, unknown>
  } catch {
    return []
  }
  const segments = Array.isArray(meta.segments) ? meta.segments : []
  const parts: RenderPart[] = []
  for (const item of segments) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    if (record.kind === 'text' && typeof record.text === 'string') {
      parts.push({ kind: 'text', text: record.text })
      continue
    }
    if (record.kind !== 'image' || typeof record.value !== 'string') continue
    const fileId = record.value.split('|')[0]
    const file = props.files.find((task) => task.fileId === fileId)
    if (
      file !== undefined &&
      IMAGE_EXTENSIONS.test(file.name) &&
      (file.direction === 'out' || file.state === 'done')
    ) {
      parts.push({
        kind: 'image',
        url: `lanpost-file:///${encodeURIComponent(file.id)}`,
        file
      })
      continue
    }
    const sticker = emotionByKey(record.value)
    if (sticker !== null) {
      parts.push({ kind: 'sticker', url: emotionUrl(sticker), tips: sticker.tips })
    }
  }
  return parts
})

const hasSegments = computed(() => renderParts.value.length > 0)

// 只有图片或表情、没有文字时才去掉气泡底色；带文字的消息仍要套气泡背景
const segmentsHaveText = computed(() =>
  renderParts.value.some((part) => part.kind === 'text' && part.text.trim() !== '')
)

// 一条消息里的图片要么一起出现，要么先显示加载提示，避免一张一张往外蹦
const pendingImages = computed(() => {
  let meta: Record<string, unknown>
  try {
    meta = JSON.parse(props.message.meta) as Record<string, unknown>
  } catch {
    return 0
  }
  const segments = Array.isArray(meta.segments) ? meta.segments : []
  let pending = 0
  for (const item of segments) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    if (record.kind !== 'image' || typeof record.value !== 'string') continue
    const fileId = record.value.split('|')[0]
    const file = props.files.find((task) => task.fileId === fileId)
    if (
      file !== undefined &&
      (file.direction === 'out' || file.state === 'done' || file.state === 'failed')
    ) {
      continue
    }
    if (emotionByKey(record.value) !== null) continue
    pending += 1
  }
  return pending
})

const textBody = computed(() => {
  if (hasSegments.value) return ''
  if (stickerUrl.value !== '') return ''
  return props.message.text.replace(/\[图片\]/g, '').trim()
})

const file = computed(() => props.files[0] ?? null)

// 内置表情：meta 里存的是表情表的 Id 或文件名，用本机表情包渲染，不走文件通道
const stickerKey = computed(() => {
  let meta: Record<string, unknown>
  try {
    meta = JSON.parse(props.message.meta) as Record<string, unknown>
  } catch {
    return ''
  }
  return typeof meta.sticker === 'string' ? meta.sticker : ''
})

const sticker = computed(() => (stickerKey.value === '' ? null : emotionByKey(stickerKey.value)))
const stickerUrl = computed(() => (sticker.value === null ? '' : emotionUrl(sticker.value)))

// 微信/QQ 表情是按图片发的，气泡里固定小尺寸显示
const imageSticker = computed(() => {
  try {
    const meta = JSON.parse(props.message.meta) as Record<string, unknown>
    return meta.sticker === true
  } catch {
    return false
  }
})

// 文件夹气泡的信息都放在 meta 里：大小、项数、收发方向与完成状态
const folderMetaRaw = computed<Record<string, unknown>>(() => {
  try {
    return JSON.parse(props.message.meta) as Record<string, unknown>
  } catch {
    return {}
  }
})

// 收到的文件夹按真实客户端的说法显示状态，发出的按发送状态
const folderIncoming = computed(() => folderMetaRaw.value.incoming === true)
const folderDone = computed(() => folderMetaRaw.value.done === true)
const folderPending = computed(() => folderMetaRaw.value.pending === true)
const folderRejected = computed(() => folderMetaRaw.value.rejected === true)
const folderCanceled = computed(() => folderMetaRaw.value.canceled === true)
const folderPhase = computed(() =>
  typeof folderMetaRaw.value.phase === 'string' ? folderMetaRaw.value.phase : ''
)
const folderTaskId = computed(() =>
  typeof folderMetaRaw.value.taskId === 'string' ? folderMetaRaw.value.taskId : ''
)
// 私有文件夹任务在等待或传输中可以停止；群文件夹不走这条任务号
const folderActive = computed(
  () =>
    folderTaskId.value !== '' &&
    folderMetaRaw.value.source === 'private-folder' &&
    !folderDone.value &&
    !folderPending.value &&
    !folderRejected.value &&
    !folderCanceled.value
)

const folderStateText = computed(() => {
  if (folderCanceled.value) {
    return folderMetaRaw.value.peerStopped === true ? '对方已停止' : '已停止'
  }
  if (folderRejected.value) return folderIncoming.value ? '已拒绝' : '对方已拒绝'
  if (!folderIncoming.value) {
    if (props.message.status === 'failed') return '发送失败'
    if (folderDone.value) return '已发送'
    if (folderPhase.value === 'waiting') return '等待对方接收'
    return '发送中'
  }
  if (folderPending.value) return '等待接收'
  if (typeof folderMetaRaw.value.error === 'string') return '接收失败'
  return folderDone.value ? '接收成功' : '接收中'
})

const folderMeta = computed(() => {
  const meta = folderMetaRaw.value
  const parts: string[] = []
  if (typeof meta.size === 'number') parts.push(formatSize(meta.size))
  if (typeof meta.count === 'number') parts.push(`${meta.count} 个文件`)
  const received = typeof meta.received === 'number' ? meta.received : 0
  const size = typeof meta.size === 'number' ? meta.size : 0
  if (!folderDone.value && received > 0 && size > 0) {
    parts.push(`${Math.min(99, Math.floor((received / size) * 100))}%`)
  }
  parts.push(folderStateText.value)
  return parts.join(' · ')
})

// 群文件的下载回执：谁已经把这个文件拉走了
const downloadedBy = computed(() => {
  try {
    const meta = JSON.parse(props.message.meta) as Record<string, unknown>
    return Array.isArray(meta.downloadedBy)
      ? (meta.downloadedBy as unknown[]).filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
})

// 群文件每个成员的下载状态存在消息 meta 的 memberResults 里
const groupFileMembers = computed<GroupFileMemberResult[]>(() => {
  if (props.message.kind !== 'file') return []
  try {
    const meta = JSON.parse(props.message.meta) as Record<string, unknown>
    return Array.isArray(meta.memberResults) ? groupFileMemberResults(props.message.meta) : []
  } catch {
    return []
  }
})

// 旧消息只有 downloadedBy 名单，没有逐成员结果；合并显示时不能丢掉旧名单
const legacyDownloadedBy = computed(() => {
  const names = new Set(
    groupFileMembers.value.filter((member) => member.state === 'done').map((member) => member.name)
  )
  return downloadedBy.value.filter((name) => !names.has(name))
})

const groupFileSize = computed(() => {
  if (props.message.kind !== 'file') return 0
  let meta: Record<string, unknown>
  try {
    meta = JSON.parse(props.message.meta) as Record<string, unknown>
  } catch {
    return file.value?.size ?? 0
  }
  if (typeof meta.size === 'number' && meta.size > 0) return meta.size
  return file.value?.size ?? 0
})

function memberStateText(member: GroupFileMemberResult): string {
  switch (member.state) {
    case 'pending':
      return '等待下载'
    case 'transferring': {
      const total = groupFileSize.value
      if (total <= 0) return '下载中'
      return `下载中 ${Math.min(100, Math.floor((member.received / total) * 100))}%`
    }
    case 'done':
      return '已下载'
    case 'failed':
      return member.error === '' ? '下载失败' : `下载失败：${member.error}`
  }
}

// 群消息里显示发送者名字，私聊不显示
const senderLabel = computed(() => {
  if (props.own) return ''
  try {
    const meta = JSON.parse(props.message.meta) as Record<string, unknown>
    return typeof meta.senderName === 'string' ? meta.senderName : ''
  } catch {
    return ''
  }
})

// 文件夹卡片上的“打开文件夹”，路径来自消息 meta
const folderPath = computed(() => {
  try {
    const meta = JSON.parse(props.message.meta) as Record<string, unknown>
    return typeof meta.dir === 'string' ? meta.dir : ''
  } catch {
    return ''
  }
})

async function openFolder(): Promise<void> {
  if (folderPath.value === '') return
  try {
    await window.api.files.openPath(folderPath.value)
  } catch (reason) {
    store.reportError(errorMessage(reason))
  }
}

async function revealFolder(): Promise<void> {
  if (folderPath.value === '') return
  try {
    await window.api.files.revealPath(folderPath.value)
  } catch (reason) {
    store.reportError(errorMessage(reason))
  }
}

async function acceptFolder(): Promise<void> {
  if (folderTaskId.value === '') return
  try {
    await window.api.files.acceptFolder(folderTaskId.value)
  } catch (reason) {
    store.reportError(errorMessage(reason))
  }
}

async function rejectFolder(): Promise<void> {
  if (folderTaskId.value === '') return
  try {
    await window.api.files.rejectFolder(folderTaskId.value)
  } catch (reason) {
    store.reportError(errorMessage(reason))
  }
}

async function cancelFolder(): Promise<void> {
  if (folderTaskId.value === '') return
  try {
    await window.api.files.cancelFolder(folderTaskId.value)
  } catch (reason) {
    store.reportError(errorMessage(reason))
  }
}
</script>

<template>
  <div class="message" :class="{ flash: flash === true }" :data-message-id="message.id">
    <div v-if="showTime" class="time">{{ formatClock(message.createdAt) }}</div>

    <div v-if="message.kind === 'system'" class="system">
      <span>{{ message.text }}</span>
    </div>

    <div v-else class="row" :class="{ own }" @contextmenu.prevent="openMessageMenu">
      <span class="avatar" :class="own ? 'own' : 'other'">
        <img v-if="avatarUrl(avatarMd5) !== ''" :src="avatarUrl(avatarMd5)" alt="" />
        <template v-else>{{ own ? ownInitial : otherInitial }}</template>
      </span>

      <div class="content">
        <span v-if="senderLabel !== ''" class="sender">{{ senderLabel }}</span>
        <div v-if="message.kind === 'folder'" class="bubble folder-bubble">
          <div class="folder-card">
            <div class="folder-main">
              <span class="folder-icon">
                <Folder :size="42" :stroke-width="1.2" fill="#f7a72c" color="#e5941f" />
              </span>
              <div class="folder-text">
                <p class="folder-name" :title="message.text">{{ message.text || '文件夹' }}</p>
                <p class="folder-meta">{{ folderMeta }}</p>
              </div>
            </div>
            <div v-if="folderPending" class="folder-actions">
              <span class="folder-spacer" />
              <button class="folder-link primary" @click="acceptFolder">接收</button>
              <button class="folder-link" @click="rejectFolder">拒绝</button>
            </div>
            <div v-else-if="folderActive" class="folder-actions">
              <span class="folder-spacer" />
              <button class="folder-link" @click="cancelFolder">停止</button>
            </div>
            <div
              v-else-if="(folderIncoming ? folderDone : folderPath !== '') && !folderCanceled"
              class="folder-actions"
            >
              <span class="folder-spacer" />
              <button class="folder-link" @click="openFolder">打开</button>
              <button class="folder-link" @click="revealFolder">打开文件夹</button>
            </div>
          </div>
          <p v-if="downloadedBy.length > 0" class="downloaded">
            已下载：{{ downloadedBy.join('、') }}
          </p>
        </div>

        <div v-else-if="message.kind === 'file'" class="bubble file-bubble">
          <FileCard v-if="file" :file="file" />
          <div v-else class="file-missing">
            <FileText :size="20" :stroke-width="1.6" />
            <div>
              <p class="missing-name">{{ message.text || '文件' }}</p>
              <p class="missing-hint">文件记录不可用</p>
            </div>
          </div>
          <ul v-if="groupFileMembers.length > 0" class="group-file-members">
            <li v-for="member in groupFileMembers" :key="member.key" class="group-file-member">
              <span class="member-name">{{ member.name }}</span>
              <span class="member-state" :class="'state-' + member.state">
                {{ memberStateText(member) }}
              </span>
            </li>
          </ul>
          <p v-if="groupFileMembers.length === 0 && downloadedBy.length > 0" class="downloaded">
            已下载：{{ downloadedBy.join('、') }}
          </p>
          <p
            v-else-if="groupFileMembers.length > 0 && legacyDownloadedBy.length > 0"
            class="downloaded"
          >
            已下载：{{ legacyDownloadedBy.join('、') }}
          </p>
        </div>

        <div
          v-else
          class="bubble text-bubble"
          :class="{
            failed: message.status === 'failed',
            'image-bubble': (hasSegments && !segmentsHaveText) || stickerUrl !== '',
            'sticker-bubble': stickerUrl !== '' && !hasSegments
          }"
        >
          <div v-if="hasSegments && pendingImages > 0" class="segment-loading">图片加载中…</div>
          <div v-else-if="hasSegments" class="segment-row">
            <template v-for="(part, index) in renderParts" :key="index">
              <span v-if="part.kind === 'text'" class="segment-text">{{ part.text }}</span>
              <img
                v-else-if="part.kind === 'image'"
                class="inline-image"
                :class="{ 'sticker-photo': imageSticker }"
                :src="part.url"
                :alt="part.file.name"
                title="查看大图"
                loading="lazy"
                @click="previewImage(part.file)"
                @contextmenu.prevent="openImageMenu(part.file, $event)"
              />
              <img v-else class="sticker-image segment-sticker" :src="part.url" :alt="part.tips" />
            </template>
          </div>
          <img
            v-else-if="stickerUrl !== ''"
            class="sticker-image"
            :src="stickerUrl"
            :alt="sticker?.tips ?? '表情'"
          />
          <span v-if="textBody !== ''" class="text-body">{{ textBody }}</span>
        </div>

        <div v-if="showStatus" class="meta" :class="statusClass">
          <component
            :is="statusIcon"
            :size="12"
            :stroke-width="1.9"
            :class="{ spin: message.status === 'sending' }"
          />
          <span>{{ statusText }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.message {
  display: flex;
  flex-direction: column;
  margin-bottom: var(--msg-gap);
}

.message.flash {
  animation: message-flash 1.6s ease;
}

@keyframes message-flash {
  0%,
  60% {
    background: rgba(255, 208, 92, 0.32);
    border-radius: 8px;
  }

  100% {
    background: transparent;
  }
}

.time {
  align-self: center;
  margin: -4px 0 8px;
  font-size: 11px;
  color: var(--text-muted);
}

.system {
  align-self: center;
  max-width: 70%;
  padding: 2px 10px;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-secondary);
  text-align: center;
  word-break: break-word;
}

/* 群成员变动等系统提示按公告样式显示成灰底圆角 */
.system span {
  display: inline-block;
  padding: 3px 10px;
  border-radius: 4px;
  background: #e9e9e9;
}

.row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  max-width: 100%;
}

.row.own {
  flex-direction: row-reverse;
}

.avatar {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: var(--avatar-radius);
  color: #ffffff;
  font-size: 13px;
  font-weight: 500;
  user-select: none;
}

.avatar.own {
  background: var(--accent);
}

.avatar.other {
  background: #7f8f9f;
}

.avatar img {
  width: 100%;
  height: 100%;
  border-radius: inherit;
  object-fit: cover;
}

.content {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  /* 宽窗口下气泡贴着两侧，正文行宽仍控制在易读范围 */
  max-width: min(60%, 640px);
}

.row.own .content {
  align-items: flex-end;
}

.bubble {
  max-width: 100%;
  border-radius: var(--radius-bubble);
  font-size: var(--chat-font-size);
  line-height: 1.55;
  color: #191919;
}

.sender {
  margin-bottom: 3px;
  font-size: 11px;
  color: var(--text-muted);
}

.text-bubble {
  padding: 9px 12px;
  background: var(--other-bubble);
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.row.own .text-bubble {
  background: var(--own-bubble);
}

.text-bubble.failed {
  box-shadow: 0 0 0 1px rgba(250, 81, 81, 0.55);
}

/* 图片不加气泡底色和留白，直接显示图片本身 */
.text-bubble.image-bubble,
.row.own .text-bubble.image-bubble {
  padding: 0;
  background: transparent;
}

.text-bubble.image-bubble .text-body {
  padding: 6px 10px;
}

.inline-image {
  display: block;
  max-width: 280px;
  max-height: 320px;
  border-radius: 10px;
  cursor: zoom-in;
  object-fit: contain;
}

/* 一条消息里的多张图片并排显示 */
.image-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

/* 文字与图片混排时保持 dt 的顺序 */
.segment-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
}

.segment-text {
  white-space: pre-wrap;
  word-break: break-word;
}

.segment-sticker {
  width: 40px;
  height: 40px;
}

.segment-loading {
  font-size: 12px;
  color: var(--text-muted);
}

/* 表情不套气泡底色，按原始尺寸显示 */
.sticker-bubble {
  padding: 0;
  background: transparent;
}

.row.own .sticker-bubble {
  background: transparent;
}

.sticker-image {
  display: block;
  width: 84px;
  height: 84px;
  object-fit: contain;
}

/* 表情按图片发送时不超过 40px，原图更小就按原尺寸显示，避免放大成马赛克 */
.inline-image.sticker-photo {
  width: auto;
  height: auto;
  max-width: 40px;
  max-height: 40px;
  object-fit: contain;
  border-radius: 0;
  cursor: default;
}

.text-body {
  display: block;
}

.inline-image + .text-body {
  margin-top: 6px;
}

.file-bubble {
  background: transparent;
}

.folder-bubble {
  background: transparent;
}

.folder-card {
  width: 300px;
  max-width: 100%;
  padding: 10px 12px;
  border: 1px solid rgba(0, 0, 0, 0.05);
  border-radius: var(--radius-card);
  background: var(--card-bg);
}

.folder-main {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.folder-icon {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  color: #e5941f;
}

.folder-text {
  flex: 1;
  min-width: 0;
}

.folder-name {
  margin: 1px 0 5px;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: 13px;
  line-height: 1.4;
  color: var(--text);
  word-break: break-all;
}

.folder-meta {
  margin: 0;
  font-size: 11px;
  color: var(--text-secondary);
}

/* 底部动作栏：分隔线上面是文件信息，下面按真实客户端的样子放文字入口 */
.folder-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid #e7e7e7;
}

.folder-spacer {
  flex: 1;
}

.folder-link {
  padding: 0;
  border: 0;
  background: transparent;
  color: #1a73e8;
  font-size: 12px;
  cursor: pointer;
}

.folder-link:hover {
  text-decoration: underline;
}

.folder-link.primary {
  font-weight: 600;
}

.file-missing {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 220px;
  padding: 10px 12px;
  border-radius: var(--radius-card);
  background: var(--card-bg);
  color: var(--text-secondary);
}

.downloaded {
  margin: 4px 0 0;
  padding-left: 2px;
  font-size: 11px;
  color: var(--text-muted);
}

.group-file-members {
  list-style: none;
  margin: 6px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 220px;
}

.group-file-member {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  padding-left: 2px;
  font-size: 11px;
  color: var(--text-muted);
}

.member-name {
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.member-state {
  text-align: right;
  word-break: break-all;
}

.member-state.state-done {
  color: var(--text-secondary);
}

.member-state.state-failed {
  color: var(--danger);
}

.missing-name {
  margin: 0 0 3px;
  font-size: 13px;
  color: var(--text);
  word-break: break-all;
}

.missing-hint {
  margin: 0;
  font-size: 11px;
  color: var(--text-muted);
}

.meta {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-top: 4px;
  padding-right: 2px;
  font-size: 10.5px;
  color: var(--text-muted);
}

.meta.read {
  color: #7db894;
}

.meta.failed {
  color: var(--danger);
}

.spin {
  animation: spin 0.9s linear infinite;
}

/* 收到的文件夹：保留卡片样式，动作按真实客户端的写法给出两个入口 */
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
