<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useEventListener } from '@vueuse/core'
import {
  ArrowLeft,
  Bell,
  CircleAlert,
  FolderOpen,
  HardDrive,
  Headphones,
  Info,
  Keyboard,
  Network,
  Palette,
  RotateCcw,
  SlidersHorizontal,
  UserRound,
  X
} from '@lucide/vue'
import type {
  AppInfo,
  FirewallStatus,
  GatewayStatus,
  NwtImportPreview,
  NwtImportSummary
} from '../../../shared/ipc'
import {
  DEFAULT_SHORTCUTS,
  defaultSettings,
  type Settings,
  type SettingsPatch
} from '../../../shared/settings'
import { mergeSettings } from '../../../shared/settings-merge'
import { NOTIFY_SOUND_OPTIONS } from '../../../shared/notify-sounds'
import { APP_NAME } from '../../../shared/app'
import { acceleratorFromKeyStroke } from '../utils/accelerator'
import { avatarUrl } from '../utils/avatar'
import { errorMessage } from '../utils/errors'
import { playNotifySound } from '../utils/notify-sound'
import { comparePinyin } from '../utils/pinyin'
import { useAppStore } from '../stores/app'
import NwtImportDialog from './NwtImportDialog.vue'
import ToggleSwitch from './ToggleSwitch.vue'

const props = withDefaults(
  defineProps<{
    networkUnlocked?: boolean
  }>(),
  { networkUnlocked: false }
)

const emit = defineEmits<{
  close: []
  saved: [settings: Settings]
}>()

const allCategories = [
  { id: 'identity', label: '账号', icon: UserRound },
  { id: 'network', label: '网络', icon: Network },
  { id: 'notify', label: '消息', icon: Bell },
  { id: 'files', label: '文件', icon: FolderOpen },
  { id: 'appearance', label: '外观', icon: Palette },
  { id: 'general', label: '通用', icon: SlidersHorizontal },
  { id: 'shortcuts', label: '快捷键', icon: Keyboard },
  { id: 'storage', label: '存储', icon: HardDrive },
  { id: 'about', label: '关于', icon: Info }
] as const

// 网络设置默认隐藏，连续点击设置按钮解锁后才出现在左侧分类里
const categories = computed(() =>
  allCategories.filter((item) => item.id !== 'network' || props.networkUnlocked)
)

type CategoryId = (typeof allCategories)[number]['id']
type Section = Exclude<keyof Settings, 'version'>
type ShortcutAction = keyof typeof DEFAULT_SHORTCUTS

const shortcutItems: Array<{
  key: ShortcutAction
  label: string
  hint: string
  fallback: string
}> = [
  {
    key: 'toggleWindow',
    label: '显示/隐藏主窗口',
    hint: '在任意程序中按下都能切换内网传书窗口',
    fallback: DEFAULT_SHORTCUTS.toggleWindow
  },
  {
    key: 'openReceiveDir',
    label: '打开接收文件目录',
    hint: '在文件管理器中打开当前接收目录',
    fallback: DEFAULT_SHORTCUTS.openReceiveDir
  }
]

const current = ref<CategoryId>('identity')
const settings = ref<Settings>(structuredClone(defaultSettings))
const privateSeedsText = ref('')
const pending = ref(0)
const error = ref('')
const saved = ref(false)
const confirmingReset = ref(false)
const recording = ref<ShortcutAction | null>(null)
const recordTip = ref('')
const startAtLoginBusy = ref(false)
const logBusy = ref(false)
const logNote = ref('')
const appInfo = ref<AppInfo | null>(null)
const appInfoError = ref('')
const firewall = ref<FirewallStatus | null>(null)
const firewallBusy = ref(false)
const gatewayStatus = ref<GatewayStatus | null>(null)
const gatewayBusy = ref(false)
const gatewayNote = ref('')
const nwtBusy = ref(false)
const nwtResult = ref('')
const nwtPreview = ref<NwtImportPreview | null>(null)

const store = useAppStore()

// 公司与部门的下拉选项来自局域网内已发现联系人的资料，仍然是可输入的自由文本
function peerOptions(field: 'corporation' | 'department'): string[] {
  const values = new Set<string>()
  for (const peer of store.peers) {
    const value = peer[field].trim()
    if (value !== '') values.add(value)
  }
  return [...values].sort(comparePinyin)
}
const corporationOptions = computed(() => peerOptions('corporation'))
const departmentOptions = computed(() => peerOptions('department'))
let savedTimer: number | undefined
// 设置补丁按顺序逐个提交；连续切换多个开关时不会互相覆盖
let saveQueue: Promise<void> = Promise.resolve()

const currentLabel = computed(
  () => categories.value.find((item) => item.id === current.value)?.label ?? ''
)
const appName = computed(() => appInfo.value?.name ?? APP_NAME)
const platformText = computed(() => {
  switch (appInfo.value?.platform) {
    case 'win32':
      return 'Windows'
    case 'linux':
      return 'Linux'
    case 'darwin':
      return 'macOS'
    default:
      return appInfo.value?.platform ?? '—'
  }
})
const versionText = computed(() => {
  if (appInfo.value) return `版本 ${appInfo.value.version}`
  if (appInfoError.value) return '版本信息不可用'
  return '正在读取版本…'
})
const firewallLabel = computed(() => {
  switch (firewall.value?.state) {
    case 'allowed':
      return '已放行'
    case 'blocked':
      return '被阻止'
    case 'missing':
      return '未放行'
    case 'manual':
      return '需确认'
    case 'unsupported':
      return '无需配置'
    case 'unknown':
      return '未知'
    default:
      return '检测中…'
  }
})
const firewallHint = computed(
  () => firewall.value?.detail ?? '正在检测防火墙规则，其他设备需要连接到本机'
)
const showFirewallRepair = computed(
  () =>
    firewall.value !== null &&
    firewall.value.state !== 'allowed' &&
    firewall.value.state !== 'unsupported'
)

function syncTextFields(): void {
  privateSeedsText.value = settings.value.network.privateSeeds.join('\n')
}

function applySettings(next: Settings): void {
  settings.value = next
  syncTextFields()
}

async function loadSettings(): Promise<void> {
  try {
    applySettings(await window.api.settings.get())
  } catch (reason) {
    error.value = errorMessage(reason)
  }
}

async function pickAvatar(): Promise<void> {
  try {
    await window.api.identity.pickAvatar()
    await loadSettings()
    emit('saved', settings.value)
  } catch (reason) {
    error.value = errorMessage(reason)
  }
}

async function clearAvatar(): Promise<void> {
  try {
    await window.api.identity.clearAvatar()
    await loadSettings()
    emit('saved', settings.value)
  } catch (reason) {
    error.value = errorMessage(reason)
  }
}

// 选完目录先拿预览，再由用户在弹窗里勾选导入范围
async function startNwtImport(): Promise<void> {
  if (nwtBusy.value) return
  nwtBusy.value = true
  error.value = ''
  nwtResult.value = ''
  try {
    const preview = await window.api.storage.previewNwtImport()
    if (preview.canceled) return
    nwtPreview.value = preview
  } catch (reason) {
    error.value = errorMessage(reason)
  } finally {
    nwtBusy.value = false
  }
}

async function finishNwtImport(summary: NwtImportSummary): Promise<void> {
  nwtPreview.value = null
  await loadSettings()
  emit('saved', settings.value)
  const parts: string[] = []
  if (summary.groupCount > 0) parts.push(`群 ${summary.groupCount} 个`)
  parts.push(`会话 ${summary.sessions} 个`, `消息 ${summary.messages} 条`)
  if (summary.files > 0) parts.push(`文件记录 ${summary.files} 个`)
  if (summary.skipped > 0) parts.push(`跳过重复 ${summary.skipped} 条`)
  nwtResult.value = `已导入 ${summary.displayName}（${summary.privateId.slice(0, 8)}）：${parts.join('，')}`
}

async function pickReceiveDir(): Promise<void> {
  try {
    const path = await window.api.files.pickReceiveDir()
    if (path === null) return
    settings.value.files.receiveDir = path
    saveField('files', { receiveDir: path })
  } catch (reason) {
    error.value = errorMessage(reason)
  }
}

async function quitApp(): Promise<void> {
  try {
    await window.api.app.quit()
  } catch (reason) {
    error.value = errorMessage(reason)
  }
}

async function loadAppInfo(): Promise<void> {
  try {
    appInfo.value = await window.api.app.info()
  } catch (reason) {
    appInfoError.value = errorMessage(reason)
  }
}

async function loadFirewall(): Promise<void> {
  try {
    firewall.value = await window.api.firewall.check()
  } catch (reason) {
    firewall.value = { state: 'unknown', executable: '', detail: errorMessage(reason) }
  }
}

async function repairFirewall(): Promise<void> {
  if (firewallBusy.value) return
  firewallBusy.value = true
  error.value = ''
  try {
    firewall.value = await window.api.firewall.repair()
  } catch (reason) {
    error.value = errorMessage(reason)
  } finally {
    firewallBusy.value = false
  }
}

const gatewayStateText = computed(() => {
  const status = gatewayStatus.value
  if (status === null) return '尚未读取状态'
  if (status.lastError !== '') return `启动失败：${status.lastError}`
  if (!status.enabled) return '未启用'
  if (status.pending) return '配置已修改，重启后生效'
  if (!status.running) return '正在启动…'
  const endpoint = new URL(status.url)
  return `${endpoint.host} · ${status.clients} 个连接`
})

async function loadGatewayStatus(): Promise<void> {
  try {
    gatewayStatus.value = await window.api.gateway.status()
  } catch (reason) {
    gatewayStatus.value = null
    gatewayNote.value = errorMessage(reason)
  }
}

// network 段在 SettingsPatch 里是浅合并，必须整体带上 rpc 对象
function saveRpcField(patch: Partial<Settings['network']['rpc']>): void {
  const rpc = { ...settings.value.network.rpc, ...patch }
  settings.value.network.rpc = rpc
  saveField('network', { rpc })
  gatewayNote.value =
    patch.enabled === undefined
      ? '设置已保存，点开关旁的「重启」后生效'
      : '开关已保存，网关正在启动或停止'
  window.setTimeout(() => void loadGatewayStatus(), 300)
  if (patch.enabled !== undefined) window.setTimeout(() => void loadGatewayStatus(), 1200)
}

async function reloadGateway(): Promise<void> {
  if (gatewayBusy.value) return
  gatewayBusy.value = true
  error.value = ''
  try {
    await window.api.gateway.reload()
    await loadGatewayStatus()
    gatewayNote.value = '网关已按当前设置重启'
  } catch (reason) {
    gatewayNote.value = errorMessage(reason)
  } finally {
    gatewayBusy.value = false
  }
}

async function rotateGatewayToken(): Promise<void> {
  if (gatewayBusy.value) return
  gatewayBusy.value = true
  error.value = ''
  try {
    await window.api.gateway.rotateToken()
    await loadSettings()
    await loadGatewayStatus()
    gatewayNote.value = '令牌已重新生成，旧连接已断开'
  } catch (reason) {
    gatewayNote.value = errorMessage(reason)
  } finally {
    gatewayBusy.value = false
  }
}

async function copyGatewayToken(): Promise<void> {
  const token = settings.value.network.rpc.token
  if (token === '') return
  try {
    await navigator.clipboard.writeText(token)
    gatewayNote.value = '令牌已复制到剪贴板'
  } catch {
    gatewayNote.value = '复制失败，请手动选择令牌文本'
  }
}

async function pushPatch(patch: SettingsPatch): Promise<void> {
  // 先在界面上生效：连续切换多个开关时不必等上一次保存往返
  settings.value = mergeSettings(settings.value, patch)
  pending.value += 1
  error.value = ''
  const run = saveQueue.then(async () => {
    try {
      const next = await window.api.settings.update(patch)
      // 只应用最后一次响应，排队中的改动不会被旧快照覆盖
      if (pending.value === 1) {
        applySettings(next)
        emit('saved', next)
      }
      saved.value = true
      if (savedTimer !== undefined) window.clearTimeout(savedTimer)
      savedTimer = window.setTimeout(() => {
        saved.value = false
      }, 1800)
    } catch (reason) {
      error.value = errorMessage(reason)
      if (pending.value === 1) {
        await loadSettings()
      }
    } finally {
      pending.value -= 1
    }
  })
  saveQueue = run
  await run
}

function saveField<K extends Section>(section: K, patch: Partial<Settings[K]>): void {
  void pushPatch({ [section]: patch } as SettingsPatch)
}

function previewSound(): void {
  playNotifySound(settings.value.notify.soundPreset)
}

function savePrivateSeeds(): void {
  const list = privateSeedsText.value
    .split(/[\s,;，；]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  settings.value.network.privateSeeds = list
  saveField('network', { privateSeeds: list })
}

function setDensity(density: Settings['appearance']['density']): void {
  settings.value.appearance.density = density
  saveField('appearance', { density })
}

async function openLogs(): Promise<void> {
  try {
    await window.api.app.openLogs()
  } catch (reason) {
    error.value = errorMessage(reason)
  }
}

async function exportLogs(): Promise<void> {
  if (logBusy.value) return
  logBusy.value = true
  error.value = ''
  try {
    logNote.value = `已导出到 ${await window.api.app.exportLogs()}`
  } catch (reason) {
    error.value = errorMessage(reason)
  } finally {
    logBusy.value = false
  }
}

async function setStartAtLogin(enabled: boolean): Promise<void> {
  if (startAtLoginBusy.value) return
  startAtLoginBusy.value = true
  error.value = ''
  try {
    const next = await window.api.settings.setStartAtLogin(enabled)
    applySettings(next)
    emit('saved', next)
  } catch (reason) {
    error.value = errorMessage(reason)
  } finally {
    startAtLoginBusy.value = false
  }
}

function startRecording(action: ShortcutAction): void {
  if (recording.value === action) {
    cancelRecording()
    return
  }
  recording.value = action
  recordTip.value = ''
  error.value = ''
  void window.api.shortcuts.setRecording(true)
}

function cancelRecording(): void {
  if (recording.value === null) return
  recording.value = null
  recordTip.value = ''
  void window.api.shortcuts.setRecording(false)
}

async function commitRecording(accelerator: string): Promise<void> {
  const action = recording.value
  if (action === null) return
  recording.value = null
  recordTip.value = ''
  try {
    if (!(await window.api.shortcuts.available(accelerator))) {
      error.value = `快捷键 ${accelerator} 已被其他程序占用，请换一个组合`
      return
    }
    settings.value.shortcuts[action] = accelerator
    await pushPatch({ shortcuts: { [action]: accelerator } })
  } catch (reason) {
    error.value = errorMessage(reason)
  } finally {
    await window.api.shortcuts.setRecording(false)
  }
}

function clearShortcut(action: ShortcutAction): void {
  cancelRecording()
  settings.value.shortcuts[action] = ''
  void pushPatch({ shortcuts: { [action]: '' } })
}

function resetShortcut(action: ShortcutAction): void {
  cancelRecording()
  settings.value.shortcuts[action] = DEFAULT_SHORTCUTS[action]
  void pushPatch({ shortcuts: { [action]: DEFAULT_SHORTCUTS[action] } })
}

function setShortcutsEnabled(enabled: boolean): void {
  settings.value.shortcuts.enabled = enabled
  if (!enabled) cancelRecording()
  void pushPatch({ shortcuts: { enabled } })
}

async function restoreDefaults(): Promise<void> {
  let next: Settings
  try {
    next = await window.api.settings.defaults()
  } catch (reason) {
    error.value = errorMessage(reason)
    return
  }
  const patch: SettingsPatch = {
    identity: next.identity,
    network: next.network,
    notify: next.notify,
    files: next.files,
    appearance: next.appearance,
    general: next.general,
    shortcuts: next.shortcuts,
    storage: next.storage
  }
  confirmingReset.value = false
  await pushPatch(patch)
}

useEventListener(
  window,
  'keydown',
  (event: KeyboardEvent) => {
    if (recording.value === null) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      cancelRecording()
      return
    }
    const accelerator = acceleratorFromKeyStroke({
      code: event.code,
      key: event.key,
      ctrl: event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey,
      meta: event.metaKey,
      repeat: event.repeat
    })
    if (accelerator === null) {
      recordTip.value = '请同时按住 Ctrl、Alt 或 Shift，再按字母、数字或功能键'
      return
    }
    void commitRecording(accelerator)
  },
  { capture: true }
)

onMounted(() => {
  void loadSettings()
  void loadAppInfo()
  void loadFirewall()
  void loadGatewayStatus()
})

onBeforeUnmount(() => {
  if (savedTimer !== undefined) window.clearTimeout(savedTimer)
  if (recording.value !== null) void window.api.shortcuts.setRecording(false)
})
</script>

<template>
  <div class="overlay">
    <aside class="side">
      <button class="back" @click="emit('close')">
        <ArrowLeft :size="15" :stroke-width="2" />
        <span>返回</span>
      </button>
      <nav class="side-nav" aria-label="设置分类">
        <button
          v-for="category in categories"
          :key="category.id"
          class="cat"
          :class="{ active: current === category.id }"
          @click="current = category.id"
        >
          <component :is="category.icon" :size="16" :stroke-width="1.8" />
          <span>{{ category.label }}</span>
        </button>
      </nav>
      <p class="side-foot">{{ appName }} · 局域网即时通信</p>
    </aside>

    <section class="panel">
      <header class="panel-head">
        <h1>{{ currentLabel }}</h1>
        <div class="save-state" aria-live="polite">
          <span v-if="pending > 0">保存中…</span>
          <span v-else-if="saved" class="done">已保存</span>
        </div>
      </header>

      <div v-if="error" class="error-line" role="alert">
        <CircleAlert :size="14" :stroke-width="2" />
        <span>{{ error }}</span>
        <button class="error-close" title="关闭错误提示" @click="error = ''">
          <X :size="12" />
        </button>
      </div>

      <div class="panel-body">
        <div v-show="current === 'identity'" class="group">
          <h2>个人资料</h2>
          <div class="row">
            <div class="row-text">
              <span class="label">头像</span>
              <p class="hint">居中裁成正方形并缩到 96×96，修改后会同步给联系人</p>
            </div>
            <div class="control avatar-control">
              <span class="avatar-preview">
                <img
                  v-if="avatarUrl(settings.identity.avatarMd5) !== ''"
                  :src="avatarUrl(settings.identity.avatarMd5)"
                  alt=""
                />
                <span v-else>无</span>
              </span>
              <button class="mini" @click="pickAvatar">更换头像</button>
              <button
                class="mini"
                :disabled="settings.identity.avatarMd5 === ''"
                @click="clearAvatar"
              >
                移除
              </button>
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <label class="label" for="setting-display-name">显示名称</label>
              <p class="hint">局域网内其他人看到的名称</p>
            </div>
            <div class="control">
              <input
                id="setting-display-name"
                v-model="settings.identity.displayName"
                class="input"
                maxlength="32"
                @change="saveField('identity', { displayName: settings.identity.displayName })"
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <label class="label" for="setting-account">协议账号</label>
              <p class="hint">私有通道中的账号名，默认取当前计算机名</p>
            </div>
            <div class="control">
              <input
                id="setting-account"
                v-model="settings.identity.account"
                class="input"
                maxlength="32"
                @change="saveField('identity', { account: settings.identity.account })"
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <label class="label" for="setting-host">主机名</label>
              <p class="hint">取自当前计算机名，禁止修改</p>
            </div>
            <div class="control">
              <input
                id="setting-host"
                v-model="settings.identity.hostName"
                class="input"
                maxlength="64"
                disabled
                title="主机名由计算机名确定，不能修改"
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <label class="label" for="setting-corporation">公司</label>
              <p class="hint">可以直接输入，也可以从局域网内联系人的信息里选</p>
            </div>
            <div class="control">
              <input
                id="setting-corporation"
                v-model="settings.identity.corporation"
                class="input"
                list="identity-corporation-options"
                maxlength="64"
                @change="saveField('identity', { corporation: settings.identity.corporation })"
              />
              <datalist id="identity-corporation-options">
                <option v-for="item in corporationOptions" :key="item" :value="item" />
              </datalist>
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <label class="label" for="setting-department">部门</label>
              <p class="hint">可以直接输入，也可以从局域网内联系人的信息里选</p>
            </div>
            <div class="control">
              <input
                id="setting-department"
                v-model="settings.identity.department"
                class="input"
                list="identity-department-options"
                maxlength="64"
                @change="saveField('identity', { department: settings.identity.department })"
              />
              <datalist id="identity-department-options">
                <option v-for="item in departmentOptions" :key="item" :value="item" />
              </datalist>
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <label class="label" for="setting-sign">个性签名</label>
            </div>
            <div class="control">
              <textarea
                id="setting-sign"
                v-model="settings.identity.sign"
                class="input textarea"
                maxlength="200"
                @change="saveField('identity', { sign: settings.identity.sign })"
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <label class="label" for="setting-status">在线状态</label>
              <p class="hint">广播给局域网内其他人的状态</p>
            </div>
            <div class="control">
              <select
                id="setting-status"
                v-model.number="settings.identity.status"
                class="input"
                @change="saveField('identity', { status: settings.identity.status })"
              >
                <option :value="0">在线</option>
                <option :value="1">忙碌</option>
                <option :value="2">离开</option>
              </select>
            </div>
          </div>
        </div>

        <div v-show="current === 'network'" class="group">
          <h2>私有通道</h2>
          <div class="row">
            <div class="row-text">
              <span class="label">发现端口<span class="restart">重启生效</span></span>
              <p class="hint">默认 9011，用于 9011/UDP 通告与应答</p>
            </div>
            <div class="control">
              <input
                v-model.number="settings.network.privatePort"
                class="input"
                type="number"
                min="1"
                max="65535"
                aria-label="发现端口"
                @change="saveField('network', { privatePort: settings.network.privatePort })"
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">ENet 端口<span class="restart">重启生效</span></span>
              <p class="hint">默认 9012，0 表示由系统分配；被占用时自动回退</p>
            </div>
            <div class="control">
              <input
                v-model.number="settings.network.privateEnetPort"
                class="input"
                type="number"
                min="0"
                max="65535"
                aria-label="ENet 端口"
                @change="
                  saveField('network', { privateEnetPort: settings.network.privateEnetPort })
                "
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">文件端口<span class="restart">重启生效</span></span>
              <p class="hint">默认 9013，私有文件通道 TCP 监听端口</p>
            </div>
            <div class="control">
              <input
                v-model.number="settings.network.privateFilePort"
                class="input"
                type="number"
                min="1"
                max="65535"
                aria-label="文件端口"
                @change="
                  saveField('network', { privateFilePort: settings.network.privateFilePort })
                "
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">文件夹端口<span class="restart">重启生效</span></span>
              <p class="hint">默认 9014，0 表示不接收文件夹</p>
            </div>
            <div class="control">
              <input
                v-model.number="settings.network.privateFolderPort"
                class="input"
                type="number"
                min="0"
                max="65535"
                aria-label="文件夹端口"
                @change="
                  saveField('network', { privateFolderPort: settings.network.privateFolderPort })
                "
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">监听地址<span class="restart">重启生效</span></span>
              <p class="hint">0.0.0.0 表示监听全部网卡</p>
            </div>
            <div class="control">
              <input
                v-model="settings.network.bindAddr"
                class="input"
                aria-label="监听地址"
                @change="saveField('network', { bindAddr: settings.network.bindAddr })"
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">发现间隔</span>
              <p class="hint">秒，范围 5 到 3600</p>
            </div>
            <div class="control">
              <input
                v-model.number="settings.network.broadcastInterval"
                class="input"
                type="number"
                min="5"
                max="3600"
                aria-label="发现间隔"
                @change="
                  saveField('network', { broadcastInterval: settings.network.broadcastInterval })
                "
              />
            </div>
          </div>
          <div class="row align-top">
            <div class="row-text">
              <label class="label" for="setting-private-seeds">固定对端地址</label>
              <p class="hint">每行一个，例如 192.168.1.20 或 192.168.1.20:9012</p>
            </div>
            <div class="control">
              <textarea
                id="setting-private-seeds"
                v-model="privateSeedsText"
                class="input textarea"
                placeholder="留空表示只依赖 9011 通告"
                @change="savePrivateSeeds"
              />
            </div>
          </div>
          <p class="note">只使用内网通私有协议；9011 广播不可达时用固定地址直连。</p>
        </div>

        <div v-show="current === 'network'" class="group">
          <h2>RPC</h2>
          <div class="row">
            <div class="row-text">
              <span class="label">允许 Agent 通过 RPC 接入</span>
              <p class="hint">切换后立即生效：关闭即停止监听，开启即使用下方令牌启动</p>
            </div>
            <div class="control control-auto">
              <button
                v-if="
                  gatewayStatus &&
                  (gatewayStatus.pending ||
                    (gatewayStatus.enabled && gatewayStatus.lastError !== ''))
                "
                class="reset"
                type="button"
                :disabled="gatewayBusy"
                @click="reloadGateway"
              >
                {{ gatewayBusy ? '重启中…' : '重启' }}
              </button>
              <ToggleSwitch
                :model-value="settings.network.rpc.enabled"
                @update:model-value="saveRpcField({ enabled: $event })"
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">监听地址</span>
              <p class="hint">默认 127.0.0.1，仅本机可访问；改成 0.0.0.0 会暴露给局域网</p>
            </div>
            <div class="control">
              <input
                v-model="settings.network.rpc.bindAddr"
                class="input"
                aria-label="RPC 监听地址"
                @change="saveRpcField({ bindAddr: settings.network.rpc.bindAddr })"
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">端口</span>
              <p class="hint">
                默认 9015（私有通道端口 9011–9014 之后），修改后点开关旁的「重启」生效
              </p>
            </div>
            <div class="control">
              <input
                v-model.number="settings.network.rpc.port"
                class="input"
                type="number"
                min="1"
                max="65535"
                aria-label="RPC 端口"
                @change="saveRpcField({ port: settings.network.rpc.port })"
              />
            </div>
          </div>
          <div class="row align-top">
            <div class="row-text">
              <label class="label" for="setting-rpc-token">访问令牌</label>
              <p class="hint">客户端用同一令牌登录；重新生成会让已连接的客户端断开</p>
            </div>
            <div class="control">
              <div class="rpc-token">
                <input
                  id="setting-rpc-token"
                  class="input"
                  :value="settings.network.rpc.token"
                  readonly
                  aria-label="RPC 访问令牌"
                />
                <button
                  class="reset"
                  type="button"
                  :disabled="settings.network.rpc.token === ''"
                  @click="copyGatewayToken"
                >
                  复制
                </button>
                <button
                  class="reset"
                  type="button"
                  :disabled="gatewayBusy"
                  @click="rotateGatewayToken"
                >
                  {{ gatewayBusy ? '生成中…' : '重新生成' }}
                </button>
              </div>
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">运行状态</span>
              <p class="hint">{{ gatewayStateText }}</p>
              <p v-if="gatewayStatus?.pending" class="hint">
                监听地址或端口已修改，点开关旁的「重启」后生效（开关切换本身立即生效）。
              </p>
              <p v-if="gatewayStatus?.running" class="hint">
                明文 HTTP/WebSocket，无 TLS；图片通道在同一端口下走 /media；默认只监听
                127.0.0.1，改成非回环地址时请只在可信网络使用。
              </p>
              <p v-if="gatewayNote" class="hint">{{ gatewayNote }}</p>
            </div>
            <div class="control control-auto">
              <button class="reset" type="button" @click="loadGatewayStatus">刷新</button>
            </div>
          </div>
          <p class="note">
            只提供本机内网通的联系人、消息与图片能力；不保存 Agent
            会话历史，令牌保存在本机设置文件里。
          </p>
        </div>

        <div v-show="current === 'notify'" class="group">
          <h2>新消息提醒</h2>
          <div class="row">
            <div class="row-text">
              <span class="label">已读回执</span>
              <p class="hint">
                关闭时发送方仅显示已送达；开启后请求对方已读回执并显示未读或已读状态。Lanpost
                作为接收端时自动回复已读状态。
              </p>
            </div>
            <div class="control control-auto">
              <ToggleSwitch
                v-model="settings.messages.requestReadReceipts"
                @update:model-value="saveField('messages', { requestReadReceipts: $event })"
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">新消息提醒</span>
              <p class="hint">关闭后全部提醒效果都不生效</p>
            </div>
            <div class="control control-auto">
              <ToggleSwitch
                v-model="settings.notify.enabled"
                @update:model-value="saveField('notify', { enabled: $event })"
              />
            </div>
          </div>
          <template v-if="settings.notify.enabled">
            <div class="row">
              <div class="row-text">
                <span class="label">提示音</span>
                <p class="hint">使用内置提示音</p>
              </div>
              <div class="control control-auto">
                <ToggleSwitch
                  v-model="settings.notify.sound"
                  @update:model-value="saveField('notify', { sound: $event })"
                />
              </div>
            </div>
            <div class="row">
              <div class="row-text">
                <label class="label" for="setting-sound-preset">提示音样式</label>
                <p class="hint">收到新消息时播放的提示音</p>
              </div>
              <div class="control">
                <select
                  id="setting-sound-preset"
                  v-model="settings.notify.soundPreset"
                  class="input"
                  @change="saveField('notify', { soundPreset: settings.notify.soundPreset })"
                >
                  <option v-for="sound in NOTIFY_SOUND_OPTIONS" :key="sound.id" :value="sound.id">
                    {{ sound.name }}
                  </option>
                </select>
                <button
                  class="mini icon-only"
                  title="试听提示音"
                  aria-label="试听提示音"
                  @click="previewSound"
                >
                  <Headphones :size="14" />
                </button>
              </div>
            </div>
            <div class="row">
              <div class="row-text">
                <span class="label">弹窗通知</span>
                <p class="hint">在屏幕右下角显示新消息弹窗</p>
              </div>
              <div class="control control-auto">
                <ToggleSwitch
                  v-model="settings.notify.popup"
                  @update:model-value="saveField('notify', { popup: $event })"
                />
              </div>
            </div>
          </template>
          <p v-else class="note">关闭后不播放提示音、不弹通知，托盘图标也不闪烁。</p>
        </div>

        <div v-show="current === 'files'" class="group">
          <h2>接收文件</h2>
          <div class="row">
            <div class="row-text">
              <label class="label" for="setting-receive-dir"
                >接收目录<span class="restart">重启生效</span></label
              >
              <p class="hint">点击选择目录，留空使用默认目录</p>
            </div>
            <div class="control path-control">
              <input
                id="setting-receive-dir"
                class="input path-input"
                :value="settings.files.receiveDir"
                :placeholder="appInfo?.defaultReceiveDir ?? '默认接收目录'"
                readonly
                title="点击选择接收目录"
                @click="pickReceiveDir"
              />
              <button
                v-if="settings.files.receiveDir !== ''"
                class="mini"
                @click="saveField('files', { receiveDir: '' })"
              >
                默认
              </button>
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">接收目录结构<span class="restart">重启生效</span></span>
              <p class="hint">按昵称建立子目录时，同一联系人的文件会放在同一路径</p>
            </div>
            <div class="control">
              <select
                v-model="settings.files.receiveLayout"
                class="input"
                @change="saveField('files', { receiveLayout: settings.files.receiveLayout })"
              >
                <option value="flat">全部放在接收目录下</option>
                <option value="nickname">按联系人昵称建立子目录</option>
              </select>
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">自动接收</span>
              <p class="hint">收到的文件直接接收，不再逐个确认</p>
            </div>
            <div class="control control-auto">
              <ToggleSwitch
                v-model="settings.files.autoAccept"
                @update:model-value="saveField('files', { autoAccept: $event })"
              />
            </div>
          </div>
        </div>

        <div v-show="current === 'appearance'" class="group">
          <h2>界面</h2>
          <div class="row">
            <div class="row-text">
              <span class="label">消息字号</span>
              <p class="hint">影响聊天气泡中的文字大小</p>
            </div>
            <div class="control">
              <input
                v-model.number="settings.appearance.fontSize"
                class="range"
                type="range"
                min="12"
                max="20"
                step="1"
                aria-label="消息字号"
                @change="saveField('appearance', { fontSize: settings.appearance.fontSize })"
              />
              <span class="value">{{ settings.appearance.fontSize }} px</span>
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">列表密度</span>
              <p class="hint">紧凑模式缩短会话行与消息间距</p>
            </div>
            <div class="control">
              <div class="segmented" role="group" aria-label="列表密度">
                <button
                  :class="{ active: settings.appearance.density === 'standard' }"
                  @click="setDensity('standard')"
                >
                  标准
                </button>
                <button
                  :class="{ active: settings.appearance.density === 'compact' }"
                  @click="setDensity('compact')"
                >
                  紧凑
                </button>
              </div>
            </div>
          </div>
          <p class="note">当前版本只提供浅色主题。</p>
        </div>

        <div v-show="current === 'general'" class="group">
          <h2>窗口与启动</h2>
          <div class="row">
            <div class="row-text">
              <span class="label">关闭窗口时最小化到托盘</span>
              <p class="hint">关闭窗口或按 Esc 都会收到托盘，退出请用托盘菜单或关于页的退出按钮</p>
            </div>
            <div class="control control-auto">
              <span class="readonly">始终</span>
            </div>
          </div>
          <div class="row">
            <div class="row-text"><span class="label">开机启动</span></div>
            <div class="control control-auto">
              <ToggleSwitch
                :model-value="settings.general.startAtLogin"
                :disabled="startAtLoginBusy"
                @update:model-value="setStartAtLogin($event)"
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">启动时隐藏窗口</span>
              <p class="hint">启动后不显示主界面，可从托盘或快捷键唤出</p>
            </div>
            <div class="control control-auto">
              <ToggleSwitch
                v-model="settings.general.startMinimized"
                @update:model-value="saveField('general', { startMinimized: $event })"
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">调试日志</span>
              <p class="hint">
                记录联系人在线变化、会话、消息与文件传输等详细信息。发行版默认关闭，开发环境默认开启。
              </p>
            </div>
            <div class="control control-auto">
              <ToggleSwitch
                :model-value="settings.general.debugLog"
                @update:model-value="saveField('general', { debugLog: $event })"
              />
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">日志文件</span>
              <p class="hint">
                日志保存在数据目录的 logs 文件夹。调试日志每次启动生成新文件，最多保留 20
                个；错误日志始终记录。 导出会打包到系统下载目录。
              </p>
              <p v-if="logNote" class="hint log-note">{{ logNote }}</p>
            </div>
            <div class="control control-auto log-actions">
              <button class="mini" @click="openLogs">打开日志目录</button>
              <button class="mini" :disabled="logBusy" @click="exportLogs">
                {{ logBusy ? '导出中…' : '导出日志' }}
              </button>
            </div>
          </div>
          <div class="row">
            <div class="row-text"><span class="label">界面语言</span></div>
            <div class="control control-auto">
              <span class="readonly">简体中文</span>
            </div>
          </div>
          <h2 class="group-gap">系统</h2>
          <div class="row">
            <div class="row-text">
              <span class="label">防火墙</span>
              <p class="hint">{{ firewallHint }}</p>
            </div>
            <div class="control control-auto">
              <span class="firewall-state" :class="firewall?.state">{{ firewallLabel }}</span>
              <button
                v-if="showFirewallRepair"
                class="reset"
                :disabled="firewallBusy"
                @click="repairFirewall"
              >
                {{ firewallBusy ? '处理中…' : '修复' }}
              </button>
            </div>
          </div>
        </div>

        <div v-show="current === 'shortcuts'" class="group">
          <h2>全局快捷键</h2>
          <div class="row">
            <div class="row-text">
              <span class="label">启用全局快捷键</span>
              <p class="hint">关闭后所有快捷键停止响应，已配置的组合会保留</p>
            </div>
            <div class="control control-auto">
              <ToggleSwitch
                v-model="settings.shortcuts.enabled"
                @update:model-value="setShortcutsEnabled($event)"
              />
            </div>
          </div>
          <div v-for="item in shortcutItems" :key="item.key" class="row">
            <div class="row-text">
              <span class="label">{{ item.label }}</span>
              <p class="hint">{{ item.hint }}</p>
            </div>
            <div class="control control-auto shortcut-control">
              <button
                class="shortcut-key"
                :class="{ recording: recording === item.key }"
                :title="recording === item.key ? '按下按键组合，Esc 取消' : '点击后按下新的快捷键'"
                @click="startRecording(item.key)"
              >
                {{
                  recording === item.key
                    ? '请按下快捷键…'
                    : settings.shortcuts[item.key] || '未设置'
                }}
              </button>
              <button
                class="shortcut-action"
                :disabled="settings.shortcuts[item.key] === ''"
                :title="`清除「${item.label}」快捷键`"
                :aria-label="`清除「${item.label}」快捷键`"
                @click="clearShortcut(item.key)"
              >
                <X :size="14" :stroke-width="1.8" />
              </button>
              <button
                class="shortcut-action"
                :disabled="settings.shortcuts[item.key] === item.fallback"
                :title="`恢复默认 ${item.fallback}`"
                aria-label="恢复默认快捷键"
                @click="resetShortcut(item.key)"
              >
                <RotateCcw :size="14" :stroke-width="1.8" />
              </button>
            </div>
          </div>
          <p v-if="recording" class="shortcut-tip">
            {{ recordTip || '请按下新的快捷键，Esc 取消' }}
          </p>
          <p v-if="!settings.shortcuts.enabled" class="shortcut-tip">
            全局快捷键当前已关闭，下面的组合不会响应；可随时重新启用。
          </p>
          <p class="note">
            快捷键在程序运行期间全局生效；录制时会暂时释放已有快捷键，Esc
            可取消。清空某一项后该项不再响应。若组合被其他程序占用，会提示更换。
          </p>
        </div>

        <div v-show="current === 'storage'" class="group">
          <h2>数据存储</h2>
          <div class="row">
            <div class="row-text"><span class="label">历史记录保留</span></div>
            <div class="control control-auto">
              <span class="readonly">永久</span>
            </div>
          </div>
          <div class="row">
            <div class="row-text">
              <span class="label">从内网通导入</span>
              <p class="hint">
                选择内网通安装目录后，可勾选账号资料、群与聊天记录；历史较多时读取会短暂卡顿，请耐心等待，不要关闭窗口
              </p>
            </div>
            <div class="control control-auto">
              <button class="mini" :disabled="nwtBusy" @click="startNwtImport">
                {{ nwtBusy ? '读取中…' : '选择目录导入' }}
              </button>
            </div>
          </div>
          <p v-if="nwtResult" class="note">{{ nwtResult }}</p>
        </div>

        <div v-show="current === 'about'" class="about">
          <div class="brand">
            <span class="logo">✉</span>
            <div>
              <h2>{{ appName }}</h2>
              <p>{{ versionText }}</p>
            </div>
          </div>
          <p class="about-text">
            面向局域网环境的即时通信客户端，基于内网通私有协议发现对端并传输消息与文件。
          </p>
          <dl class="about-list">
            <div>
              <dt>应用标识</dt>
              <dd>{{ appInfo?.appId ?? '—' }}</dd>
            </div>
            <div>
              <dt>运行平台</dt>
              <dd>{{ platformText }}</dd>
            </div>
            <div>
              <dt>通信协议</dt>
              <dd>NWT 私有协议 · 局域网发现</dd>
            </div>
          </dl>
          <p v-if="appInfoError" class="about-error">{{ appInfoError }}</p>
          <div class="about-actions">
            <button class="quit" @click="quitApp">退出内网传书</button>
          </div>
        </div>
      </div>

      <NwtImportDialog
        v-if="nwtPreview"
        :preview="nwtPreview"
        @close="nwtPreview = null"
        @done="finishNwtImport"
      />

      <footer v-if="current !== 'about'" class="panel-foot">
        <template v-if="confirmingReset">
          <span class="reset-ask">确定恢复默认设置？</span>
          <button class="reset-confirm" @click="restoreDefaults">确认</button>
          <button class="reset" @click="confirmingReset = false">取消</button>
        </template>
        <button v-else class="reset" @click="confirmingReset = true">恢复默认</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.overlay {
  position: absolute;
  inset: 0;
  z-index: 30;
  display: flex;
  background: #ffffff;
  user-select: none;
}

.side {
  flex: 0 0 190px;
  width: 190px;
  display: flex;
  flex-direction: column;
  padding: 14px 10px 12px;
  background: #f7f7f7;
  border-right: 1px solid var(--divider);
}

.back {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  align-self: flex-start;
  padding: 5px 8px;
  margin-bottom: 10px;
  border-radius: var(--radius-button);
  font-size: 12.5px;
  color: var(--text-secondary);
}

.back:hover {
  background: #ececec;
  color: var(--text);
}

.side-nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cat {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 10px;
  border-radius: var(--radius-button);
  font-size: 13px;
  color: #444444;
  text-align: left;
}

.cat:hover {
  background: #ededed;
}

.cat.active {
  background: #e4e4e4;
  color: var(--text);
  font-weight: 600;
}

.side-foot {
  margin: auto 0 0;
  padding: 0 8px;
  font-size: 10.5px;
  line-height: 1.5;
  color: #b0b0b0;
}

.panel {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.panel-head {
  flex: 0 0 56px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 28px;
  border-bottom: 1px solid var(--divider);
}

.panel-head h1 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.save-state {
  min-width: 52px;
  font-size: 11.5px;
  color: var(--text-muted);
  text-align: right;
}

.save-state .done {
  color: var(--accent);
}

.error-line {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin: 12px 28px 0;
  padding: 8px 10px;
  border-radius: var(--radius-button);
  background: #fff1f1;
  color: var(--danger);
  font-size: 11.5px;
  line-height: 1.5;
}

.error-line svg {
  flex: 0 0 auto;
  margin-top: 1px;
}

.error-line span {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}

.error-close {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  color: var(--danger);
  opacity: 0.75;
}

.error-close:hover {
  opacity: 1;
}

.panel-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 20px 28px 24px;
}

.group {
  max-width: 640px;
}

.group h2 {
  margin: 0 0 4px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}

.group h2.group-gap {
  margin-top: 22px;
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  min-height: 44px;
  padding: 8px 0;
  border-bottom: 1px solid #f0f0f0;
}

.row.align-top {
  align-items: flex-start;
  padding-top: 12px;
}

.row:last-child {
  border-bottom: 0;
}

.row-text {
  min-width: 0;
}

.label {
  display: inline-block;
  font-size: 13px;
  color: var(--text);
  line-height: 1.4;
}

.hint {
  margin: 2px 0 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.restart {
  display: inline-block;
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 3px;
  background: #fff3e0;
  color: #b8720a;
  font-size: 10px;
  line-height: 16px;
  vertical-align: 1px;
}

.control {
  flex: 0 0 230px;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.control-auto {
  flex: 0 0 auto;
}

.avatar-control {
  gap: 10px;
}

.rpc-token {
  display: flex;
  align-items: center;
  gap: 8px;
}

.rpc-token .input {
  min-width: 0;
  flex: 1;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 12px;
}

.avatar-preview {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: var(--avatar-radius);
  background: #ececec;
  color: var(--text-muted);
  font-size: 11px;
  overflow: hidden;
}

.avatar-preview img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.mini {
  height: 26px;
  padding: 0 10px;
  border: 1px solid #dcdcdc;
  border-radius: var(--radius-button);
  background: #ffffff;
  color: var(--text);
  font-size: 12px;
}

.log-actions {
  display: flex;
  gap: 6px;
}

.log-note {
  color: #3d7a52;
  word-break: break-all;
}

.mini:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}

.mini:disabled {
  border-color: #e4e5e7;
  background: #f0f1f2;
  color: #a9aeb4;
  cursor: not-allowed;
}

.input {
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border: 1px solid #dcdcdc;
  border-radius: var(--radius-button);
  background: #ffffff;
  font-size: 12.5px;
  color: var(--text);
  outline: none;
}

.input:focus {
  border-color: var(--accent);
}

.input:disabled {
  border-color: #e4e5e7;
  background: #f0f1f2;
  color: #9aa0a6;
  cursor: not-allowed;
}

.textarea {
  height: 64px;
  padding: 6px 9px;
  resize: vertical;
  line-height: 1.5;
}

select.input {
  cursor: pointer;
}

.range {
  flex: 1;
  min-width: 0;
  accent-color: var(--accent);
}

.value {
  flex: 0 0 42px;
  font-size: 11.5px;
  color: var(--text-secondary);
  text-align: right;
}

.segmented {
  display: inline-flex;
  padding: 2px;
  border-radius: var(--radius-button);
  background: #f0f0f0;
}

.segmented button {
  min-width: 56px;
  height: 24px;
  border-radius: 3px;
  font-size: 12px;
  color: var(--text-secondary);
}

.segmented button.active {
  background: #ffffff;
  color: var(--text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

.readonly {
  font-size: 12.5px;
  color: var(--text-secondary);
}

.icon-only {
  width: 26px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.note {
  margin: 14px 0 0;
  font-size: 11.5px;
  color: var(--text-muted);
}

.shortcut-tip {
  margin: 10px 0 0;
  font-size: 11.5px;
  color: var(--accent);
}

.shortcut-control {
  gap: 8px;
}

.shortcut-key {
  min-width: 152px;
  height: 30px;
  padding: 0 12px;
  border: 1px solid #dcdcdc;
  border-radius: var(--radius-button);
  background: #ffffff;
  font-size: 12px;
  color: var(--text);
  text-align: center;
}

.shortcut-key:hover {
  border-color: #c4c4c4;
}

.shortcut-key.recording {
  border-color: var(--accent);
  color: var(--accent);
  background: rgba(7, 193, 96, 0.06);
}

.shortcut-action {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: var(--radius-button);
  border: 1px solid #e0e0e0;
  background: #ffffff;
  color: var(--text-secondary);
}

.shortcut-action:hover:enabled {
  background: #f5f5f5;
  color: var(--text);
}

.shortcut-action:disabled {
  border-color: #e4e5e7;
  background: #f0f1f2;
  color: #b0b5bb;
  cursor: not-allowed;
}

.panel-foot {
  flex: 0 0 54px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 28px;
  border-top: 1px solid var(--divider);
}

.firewall-state {
  font-size: 12px;
  color: var(--text-secondary);
}

.firewall-state.allowed {
  color: var(--accent);
}

.firewall-state.blocked,
.firewall-state.missing {
  color: var(--danger);
}

.firewall-state.manual,
.firewall-state.unknown {
  color: var(--warning);
}

.reset {
  padding: 5px 10px;
  border-radius: var(--radius-button);
  border: 1px solid #e0e0e0;
  background: #ffffff;
  font-size: 12px;
  color: #666666;
}

.reset:hover:enabled {
  background: #f7f7f7;
}

.reset:disabled {
  border-color: #e4e5e7;
  background: #f0f1f2;
  color: #a9aeb4;
  cursor: not-allowed;
}

.reset-ask {
  font-size: 12px;
  color: var(--text-secondary);
}

.reset-confirm {
  padding: 5px 10px;
  border-radius: var(--radius-button);
  background: var(--danger);
  color: #ffffff;
  font-size: 12px;
}

.about {
  max-width: 560px;
  display: flex;
  flex-direction: column;
}

.about-actions {
  display: flex;
  justify-content: flex-end;
  padding-top: 22px;
}

.quit {
  height: 32px;
  padding: 0 16px;
  border: 1px solid #e3c4c0;
  border-radius: var(--radius-button);
  background: #ffffff;
  color: #b3403a;
  font-size: 12px;
}

.quit:hover {
  border-color: #c9605a;
  background: #fdf4f3;
}

.path-control {
  align-items: center;
}

.path-input {
  cursor: pointer;
}

.brand {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 6px 0 18px;
}

.logo {
  display: grid;
  place-items: center;
  width: 56px;
  height: 56px;
  border-radius: 14px;
  background: var(--accent);
  color: #ffffff;
  font-size: 28px;
  line-height: 1;
}

.brand h2 {
  margin: 0 0 4px;
  font-size: 17px;
  font-weight: 600;
}

.brand p {
  margin: 0;
  font-size: 12px;
  color: var(--text-secondary);
}

.about-text {
  margin: 0 0 18px;
  font-size: 12.5px;
  line-height: 1.7;
  color: #555555;
}

.about-list {
  margin: 0;
  border-top: 1px solid #f0f0f0;
}

.about-list > div {
  display: flex;
  gap: 20px;
  padding: 9px 0;
  border-bottom: 1px solid #f0f0f0;
  font-size: 12.5px;
}

.about-list dt {
  flex: 0 0 84px;
  color: var(--text-secondary);
}

.about-list dd {
  flex: 1;
  min-width: 0;
  margin: 0;
  color: var(--text);
  word-break: break-all;
}

.about-error {
  margin: 12px 0 0;
  font-size: 11.5px;
  color: var(--danger);
}
</style>
