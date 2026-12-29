import type { MessageInfo } from '../../../shared/domain'

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

function startOfDay(timestamp: number): number {
  const date = new Date(timestamp)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

export function initialOf(value: string): string {
  const characters = Array.from(value.trim())
  return characters.length > 0 ? characters[0].toUpperCase() : '?'
}

export function formatClock(timestamp: number): string {
  const date = new Date(timestamp)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function formatConversationTime(timestamp: number): string {
  if (!timestamp) return ''
  const today = startOfDay(Date.now())
  const day = startOfDay(timestamp)
  const days = Math.round((today - day) / 86400000)
  if (days <= 0) return formatClock(timestamp)
  if (days === 1) return '昨天'
  if (days < 7) return WEEKDAYS[new Date(timestamp).getDay()]
  const date = new Date(timestamp)
  if (date.getFullYear() === new Date().getFullYear()) {
    return `${date.getMonth() + 1}/${date.getDate()}`
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

export function formatDateDivider(timestamp: number): string {
  const today = startOfDay(Date.now())
  const day = startOfDay(timestamp)
  const days = Math.round((today - day) / 86400000)
  if (days === 0) return '今天'
  if (days === 1) return '昨天'
  const date = new Date(timestamp)
  if (date.getFullYear() === new Date().getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  if (unit === 0) return `${Math.round(value)} B`
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`
}

export function formatSpeed(bytesPerSecond: number): string {
  return `${formatSize(bytesPerSecond)}/s`
}

// 预计剩余时间：按当前速度折算，速度未知或已经收完时返回空串
export function formatRemaining(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  if (seconds < 60) return `剩余 ${Math.ceil(seconds)} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  if (minutes < 60) return rest > 0 ? `剩余 ${minutes} 分 ${rest} 秒` : `剩余 ${minutes} 分`
  const hours = Math.floor(minutes / 60)
  return `剩余 ${hours} 小时 ${minutes % 60} 分`
}

export function previewText(message: MessageInfo): string {
  const text = message.text.replace(/\s+/g, ' ').trim()
  if (message.kind === 'file') return `[文件] ${text || '文件'}`
  if (message.kind === 'folder') return `[文件夹] ${text || '文件夹'}`
  if (message.kind === 'system') return text
  return text || '[消息]'
}

export function statusLabel(status: string): string {
  switch (status) {
    case 'waiting':
      return '等待对方接收'
    case 'sending':
      return '发送中'
    case 'sent':
      return '已发送'
    case 'delivered':
      return '已送达'
    case 'read':
      return '已读'
    case 'failed':
      return '发送失败'
    case 'canceled':
      return '已取消'
    case 'queued':
      return '等待对方上线'
    default:
      return status
  }
}

export interface OutgoingStatusDisplay {
  visible: boolean
  status: string
  label: string
  showsReceipt: boolean
}

// 私聊已读状态受发送方开关和单条消息回执标记控制；群聊和进度状态保持原有显示
export function outgoingStatusDisplay(
  status: string,
  options: { group: boolean; requestReadReceipts: boolean; receiptRequested: boolean }
): OutgoingStatusDisplay {
  if (options.group) {
    return { visible: true, status, label: statusLabel(status), showsReceipt: false }
  }
  switch (status) {
    case 'failed':
      return { visible: true, status, label: '发送失败', showsReceipt: false }
    case 'sending':
      return { visible: true, status, label: '发送中', showsReceipt: false }
    case 'queued':
      return { visible: true, status, label: '等待对方上线', showsReceipt: false }
    case 'delivered':
    case 'read':
      if (options.requestReadReceipts && options.receiptRequested) {
        return {
          visible: true,
          status,
          label: status === 'read' ? '已读' : '未读',
          showsReceipt: true
        }
      }
      return { visible: true, status: 'delivered', label: '已送达', showsReceipt: false }
    default:
      return { visible: false, status, label: statusLabel(status), showsReceipt: false }
  }
}
