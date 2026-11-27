<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { onClickOutside } from '@vueuse/core'
import { Clock, Ellipsis, MessageCircle, VolumeX, X } from '@lucide/vue'
import type {
  ConversationInfo,
  FileTaskInfo,
  GroupInfo,
  GroupMemberInfo,
  LocalInfo,
  MessageInfo,
  PeerInfo,
  StagedAttachment
} from '../../../shared/domain'
import type { RichPart } from '../../../shared/ipc'
import { useAppStore } from '../stores/app'
import { avatarUrl } from '../utils/avatar'
import { errorMessage } from '../utils/errors'
import { initialOf } from '../utils/format'
import GroupMark from './GroupMark.vue'
import Composer from './Composer.vue'
import MessageHistoryDialog from './MessageHistoryDialog.vue'
import MessageList from './MessageList.vue'

const props = defineProps<{
  conversation: ConversationInfo | null
  peer: PeerInfo | null
  group: GroupInfo | null
  messages: MessageInfo[]
  files: FileTaskInfo[]
  staged: StagedAttachment[]
  local: LocalInfo | null
  loadingMessages: boolean
  sending: boolean
  unreadAfterId: number
}>()

const emit = defineEmits<{
  'send-rich': [parts: RichPart[]]
  draft: [value: string]
  'remove-staged': [id: string]
  read: []
  invite: []
  kick: [userId: string]
  leave: []
  dismiss: []
  'delete-group': []
}>()

// 搜索、分类都在历史窗口里做：聊天窗口只装最近一段，头部搜索会漏掉更早的消息
const historyOpen = ref(false)
const infoOpen = ref(false)
const infoAnchor = ref<HTMLElement | null>(null)
const store = useAppStore()
const senderAvatars = computed(() => {
  const map: Record<string, string> = {}
  for (const item of store.peers) {
    if (item.privateUserId !== undefined && item.avatarMd5 !== undefined && item.avatarMd5 !== '') {
      map[item.privateUserId] = item.avatarMd5
    }
  }
  return map
})

const headAvatar = computed(() => {
  if (props.conversation?.kind === 'group') return avatarUrl(props.group?.photoMd5 ?? '')
  return avatarUrl(props.peer?.avatarMd5)
})

async function changeGroupAvatar(): Promise<void> {
  if (props.group === null) return
  try {
    await window.api.groups.setAvatar(props.group.id)
  } catch (reason) {
    store.reportError(errorMessage(reason))
  }
}
const copied = ref(false)
const copyError = ref('')
const pending = ref<
  | null
  | { kind: 'kick'; member: GroupMemberInfo }
  | { kind: 'leave' }
  | { kind: 'dismiss' }
  | { kind: 'delete' }
>(null)
let copyTimer: number | undefined

const selfId = computed(() => props.local?.privateUserId ?? '')

const isMaster = computed(
  () => props.group !== null && selfId.value !== '' && props.group.master === selfId.value
)

const pendingText = computed(() => {
  const action = pending.value
  if (action === null) return ''
  if (action.kind === 'kick') return `把「${action.member.name}」移出群聊？`
  if (action.kind === 'leave') return '退出这个群聊？'
  if (action.kind === 'delete') return '从本机删除这个群聊？能通知到的成员会收到退群或解散。'
  return '解散这个群聊？成员将全部被移出。'
})

const presence = computed(() => {
  if (!props.conversation) return ''
  if (props.conversation.kind === 'direct' && store.isTyping(props.conversation.id)) {
    return '正在输入…'
  }
  if (props.conversation.kind === 'group') {
    return props.group === null ? '群聊' : `${props.group.members.length} 人`
  }
  if (!props.peer || !props.peer.online) return '离线'
  if (props.peer.status === 1) return '忙碌'
  if (props.peer.status === 2) return '离开'
  return '在线'
})

const presenceClass = computed(() => {
  if (props.conversation?.kind === 'group') return 'online'
  if (!props.peer?.online) return 'offline'
  if (props.peer.status === 1) return 'busy'
  if (props.peer.status === 2) return 'away'
  return 'online'
})

const ownInitial = computed(() => initialOf(props.local?.name ?? '我'))
const otherInitial = computed(() => initialOf(props.conversation?.title ?? ''))

onClickOutside(infoAnchor, () => {
  infoOpen.value = false
})

watch(
  () => props.conversation?.id,
  () => {
    infoOpen.value = false
    historyOpen.value = false
    copied.value = false
    copyError.value = ''
    pending.value = null
  }
)

function askKick(member: GroupMemberInfo): void {
  pending.value = { kind: 'kick', member }
}

function confirmPending(): void {
  const action = pending.value
  if (action === null) return
  pending.value = null
  infoOpen.value = false
  if (action.kind === 'kick') emit('kick', action.member.userId)
  else if (action.kind === 'leave') emit('leave')
  else if (action.kind === 'delete') emit('delete-group')
  else emit('dismiss')
}

function handleRecall(messageId: number): void {
  if (!props.conversation) return
  void store.recallMessage(props.conversation.id, messageId)
}

async function handleDelete(messageId: number): Promise<void> {
  if (!props.conversation) return
  const ok = await store.confirmAction(
    '删除消息',
    '确定删除这条消息吗？只删除本机记录，不影响对方。'
  )
  if (!ok) return
  await store.deleteMessage(props.conversation.id, messageId)
}

async function askClearHistory(): Promise<void> {
  if (!props.conversation) return
  const ok = await store.confirmAction(
    '清空聊天记录',
    `确定删除与「${props.conversation.title}」的全部本机聊天记录吗？此操作不可撤销，不影响对方。`
  )
  if (!ok) return
  await store.clearConversation(props.conversation.id)
  infoOpen.value = false
}

function handleDraft(value: string): void {
  emit('draft', value)
}

async function copyAddress(): Promise<void> {
  if (!props.peer) return
  copyError.value = ''
  try {
    await navigator.clipboard.writeText(props.peer.ip)
    copied.value = true
    if (copyTimer !== undefined) window.clearTimeout(copyTimer)
    copyTimer = window.setTimeout(() => {
      copied.value = false
    }, 1500)
  } catch (reason) {
    copyError.value = errorMessage(reason)
  }
}

function openHistory(): void {
  historyOpen.value = true
}

// 历史窗口点一条消息：关掉窗口，聊天窗口把它前后一段加载出来再滚过去
async function jumpToHistoryMessage(messageId: number): Promise<void> {
  historyOpen.value = false
  if (props.conversation === null) return
  await store.jumpToMessage(props.conversation.id, messageId)
}

onBeforeUnmount(() => {
  if (copyTimer !== undefined) window.clearTimeout(copyTimer)
})
</script>

<template>
  <section class="chat" aria-label="聊天区">
    <template v-if="conversation">
      <header class="chat-head">
        <span class="head-avatar">
          <span class="head-avatar-image">
            <img v-if="headAvatar !== ''" :src="headAvatar" alt="" />
            <template v-else>{{ initialOf(conversation.title) }}</template>
          </span>
          <GroupMark v-if="conversation.kind === 'group'" />
        </span>
        <div class="title-block">
          <div class="title-line">
            <h2 :title="conversation.title">{{ conversation.title }}</h2>
            <VolumeX
              v-if="conversation.muted"
              class="muted"
              :size="14"
              :stroke-width="1.8"
              title="本会话已静音"
            />
          </div>
          <div class="presence">
            <span class="dot" :class="presenceClass" />
            <span>{{ presence }}</span>
          </div>
        </div>

        <div class="head-actions">
          <button class="icon-btn" title="聊天记录" aria-label="聊天记录" @click="openHistory">
            <Clock :size="18" :stroke-width="1.9" />
          </button>

          <div ref="infoAnchor" class="info-anchor">
            <button
              class="icon-btn"
              :class="{ active: infoOpen }"
              title="聊天信息"
              aria-label="聊天信息"
              @click="infoOpen = !infoOpen"
            >
              <Ellipsis :size="18" :stroke-width="1.9" />
            </button>

            <div v-if="infoOpen" class="info-popover" role="dialog" aria-label="聊天信息">
              <header class="info-head">
                <span>聊天信息</span>
                <button class="info-close" title="关闭" @click="infoOpen = false">
                  <X :size="13" />
                </button>
              </header>
              <dl class="info-body">
                <template v-if="conversation.kind === 'group' && group">
                  <div class="group-face">
                    <span class="group-face-avatar">
                      <span class="group-face-image">
                        <img
                          v-if="avatarUrl(group.photoMd5) !== ''"
                          :src="avatarUrl(group.photoMd5)"
                          alt=""
                        />
                        <template v-else>{{ initialOf(group.name) }}</template>
                      </span>
                      <GroupMark />
                    </span>
                    <div class="group-face-main">
                      <strong :title="group.name">{{ group.name }}</strong>
                      <button v-if="isMaster" class="link" @click="changeGroupAvatar">
                        更换群头像
                      </button>
                    </div>
                  </div>
                  <div class="info-row">
                    <dt>群号</dt>
                    <dd class="group-id">{{ group.id }}</dd>
                  </div>
                  <div class="member-block">
                    <header class="member-head">
                      <span>成员（{{ group.members.length }}）</span>
                      <button v-if="isMaster" class="link" @click="emit('invite')">邀请</button>
                    </header>
                    <div class="member-list">
                      <div v-for="member in group.members" :key="member.userId" class="member-item">
                        <span class="member-name">
                          <span class="member-avatar">
                            <img
                              v-if="avatarUrl(senderAvatars[member.userId]) !== ''"
                              :src="avatarUrl(senderAvatars[member.userId])"
                              alt=""
                            />
                            <template v-else>{{ initialOf(member.name) }}</template>
                          </span>
                          {{ member.name }}
                          <em v-if="member.userId === group.master" class="tag">群主</em>
                          <em v-else-if="member.userId === selfId" class="tag">我</em>
                        </span>
                        <button
                          v-if="
                            isMaster && member.userId !== selfId && member.userId !== group.master
                          "
                          class="link danger"
                          @click="askKick(member)"
                        >
                          移出
                        </button>
                      </div>
                    </div>
                  </div>
                </template>
                <div v-if="conversation.kind === 'direct'" class="info-row">
                  <dt>账号</dt>
                  <dd>{{ peer?.user || '未知' }}</dd>
                </div>
                <div v-if="conversation.kind === 'direct'" class="info-row">
                  <dt>状态</dt>
                  <dd>{{ presence }}</dd>
                </div>
                <div v-if="peer" class="info-row">
                  <dt>地址</dt>
                  <dd class="address">
                    <span>{{ peer.ip }}</span>
                    <button class="copy" @click="copyAddress">
                      {{ copied ? '已复制' : '复制' }}
                    </button>
                  </dd>
                </div>
                <div v-if="peer" class="info-row">
                  <dt>部门</dt>
                  <dd>{{ peer.department || '未填写' }}</dd>
                </div>
                <div v-if="peer" class="info-row">
                  <dt>签名</dt>
                  <dd class="sign">{{ peer.sign || '未填写' }}</dd>
                </div>
                <div class="info-row">
                  <dt>本会话文件</dt>
                  <dd>{{ files.length }} 个</dd>
                </div>
              </dl>
              <button class="clear-history link danger" @click="askClearHistory">
                清空聊天记录
              </button>
              <template v-if="conversation.kind === 'group'">
                <div v-if="pending === null" class="group-actions">
                  <button v-if="isMaster" class="danger" @click="pending = { kind: 'dismiss' }">
                    解散群聊
                  </button>
                  <button v-else class="danger" @click="pending = { kind: 'leave' }">
                    退出群聊
                  </button>
                  <button class="danger" @click="pending = { kind: 'delete' }">删除群聊</button>
                </div>
                <div v-else class="confirm">
                  <span>{{ pendingText }}</span>
                  <button class="link" @click="pending = null">取消</button>
                  <button class="link danger" @click="confirmPending">确定</button>
                </div>
              </template>
              <p v-if="copyError" class="copy-error">{{ copyError }}</p>
            </div>
          </div>
        </div>
      </header>

      <div class="chat-body">
        <MessageList
          :messages="messages"
          :files="files"
          :conversation-id="conversation.id"
          :own-initial="ownInitial"
          :other-initial="otherInitial"
          :own-avatar-md5="local?.avatarMd5 ?? ''"
          :peer-avatar-md5="peer?.avatarMd5 ?? ''"
          :sender-avatars="senderAvatars"
          :unread-after-id="unreadAfterId"
          :loading="loadingMessages"
          :has-more="store.hasMoreMessages[conversation.id] === true"
          :loading-older="store.loadingOlderMessages[conversation.id] === true"
          :focus-message-id="store.focusMessageId"
          :group="conversation.kind === 'group'"
          @read="emit('read')"
          @recall="handleRecall"
          @delete="handleDelete"
          @load-older="store.loadOlderMessages(conversation.id)"
          @focused="store.clearFocusMessage()"
        />
      </div>

      <Composer
        :draft="conversation.draft"
        :sending="sending"
        :conversation-title="conversation.title"
        :conversation-id="conversation.id"
        :staged="staged"
        @update:draft="handleDraft"
        @send-rich="emit('send-rich', $event)"
        @remove-staged="emit('remove-staged', $event)"
        @typing="store.notifyTyping(conversation.id)"
      />

      <MessageHistoryDialog
        v-if="historyOpen"
        :conversation-id="conversation.id"
        :title="conversation.title"
        :group="conversation.kind === 'group'"
        :files="files"
        @close="historyOpen = false"
        @jump="jumpToHistoryMessage"
      />
    </template>

    <div v-else class="chat-empty">
      <span class="empty-icon">
        <MessageCircle :size="42" :stroke-width="1.2" />
      </span>
      <p>选择一个会话开始聊天</p>
      <small>从左侧会话列表中选择联系人</small>
    </div>
  </section>
</template>

<style scoped>
.chat {
  position: relative;
  flex: 1;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--page-bg);
}

.chat-head {
  position: relative;
  flex: 0 0 60px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 16px;
  border-bottom: 1px solid var(--divider);
  background: var(--page-bg);
}

.title-block {
  min-width: 0;
}

.head-avatar {
  position: relative;
  flex: 0 0 auto;
  width: 34px;
  height: 34px;
}

.head-avatar-image {
  display: grid;
  place-items: center;
  width: 100%;
  height: 100%;
  border-radius: var(--avatar-radius);
  overflow: hidden;
  background: #d9e2ea;
  color: #4c5a68;
  font-size: 13px;
  font-weight: 500;
}

.head-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.group-face {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 0 10px;
  border-bottom: 1px solid #f0f0f0;
  margin-bottom: 4px;
}

.group-face-avatar {
  position: relative;
  flex: 0 0 auto;
  width: 48px;
  height: 48px;
}

.group-face-image {
  display: grid;
  place-items: center;
  width: 100%;
  height: 100%;
  border-radius: var(--avatar-radius);
  overflow: hidden;
  background: #d9e2ea;
  color: #4c5a68;
  font-size: 18px;
}

.group-face-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.group-face-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  font-size: 12px;
}

.group-face-main strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.title-line {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

h2 {
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}

.muted {
  flex: 0 0 auto;
  color: var(--text-muted);
}

.presence {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 2px;
  font-size: 11px;
  color: var(--text-secondary);
}

.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #b8b8b8;
}

.dot.online {
  background: var(--accent);
}

.dot.busy {
  background: var(--warning);
}

.dot.away {
  background: #d9c04a;
}

.dot.offline {
  background: #b8b8b8;
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}

.info-anchor {
  position: relative;
}

.icon-btn {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-button);
  color: #5a5a5a;
}

.icon-btn:hover,
.icon-btn.active {
  background: #e7e7e7;
}

.info-popover {
  position: absolute;
  top: 34px;
  right: 0;
  z-index: 20;
  width: 268px;
  border: 1px solid #e2e2e2;
  border-radius: var(--radius-card);
  background: #ffffff;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.14);
}

.info-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 38px;
  padding: 0 12px;
  border-bottom: 1px solid var(--divider);
  font-size: 13px;
  font-weight: 600;
}

.info-close {
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  color: var(--text-secondary);
}

.info-close:hover {
  background: var(--hover);
}

.info-body {
  margin: 0;
  padding: 8px 12px 10px;
}

.info-row {
  display: flex;
  gap: 12px;
  padding: 4px 0;
  font-size: 12px;
  line-height: 1.5;
}

.info-row dt {
  flex: 0 0 62px;
  color: var(--text-secondary);
}

.info-row dd {
  flex: 1;
  min-width: 0;
  margin: 0;
  color: var(--text);
  word-break: break-word;
}

.address {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.copy {
  flex: 0 0 auto;
  font-size: 11px;
  color: var(--accent);
}

.copy:hover {
  text-decoration: underline;
}

.sign {
  white-space: pre-wrap;
}

.copy-error {
  margin: 0;
  padding: 0 12px 10px;
  font-size: 11px;
  color: var(--danger);
}

.group-id {
  font-family: ui-monospace, 'Consolas', monospace;
  font-size: 11px;
  color: var(--text-secondary);
}

.member-block {
  padding: 6px 0 2px;
}

.member-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-secondary);
}

.member-list {
  max-height: 168px;
  overflow-y: auto;
  margin-top: 4px;
}

.member-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 3px 0;
  font-size: 12px;
}

.member-name {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
}

.member-avatar {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  border-radius: 4px;
  background: #d9e2ea;
  color: #4c5a68;
  font-size: 9px;
  overflow: hidden;
}

.member-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.tag {
  flex: 0 0 auto;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--hover);
  color: var(--text-secondary);
  font-size: 10px;
  font-style: normal;
}

.link {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--accent);
  font-size: 12px;
  cursor: pointer;
}

.link.danger {
  color: var(--danger);
}

.clear-history {
  align-self: flex-start;
  margin: 8px 0 0 0;
}

.group-actions {
  display: flex;
  justify-content: flex-end;
  padding: 2px 12px 10px;
}

.group-actions button {
  padding: 4px 10px;
  border: 1px solid var(--divider);
  border-radius: 5px;
  background: transparent;
  font-size: 12px;
  cursor: pointer;
}

.group-actions button.danger {
  border-color: transparent;
  color: var(--danger);
}

.group-actions button.danger:hover {
  background: rgba(250, 81, 81, 0.08);
}

.confirm {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px 10px;
  font-size: 12px;
  color: var(--text-secondary);
}

.confirm span {
  flex: 1;
}

.chat-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.chat-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: var(--text-muted);
  user-select: none;
}

.empty-icon {
  display: grid;
  place-items: center;
  width: 72px;
  height: 72px;
  margin-bottom: 6px;
  border-radius: 18px;
  background: #ededed;
  color: #b9b9b9;
}

.chat-empty p {
  margin: 0;
  font-size: 14px;
  color: #8f8f8f;
}

.chat-empty small {
  font-size: 12px;
  color: var(--text-muted);
}
</style>
