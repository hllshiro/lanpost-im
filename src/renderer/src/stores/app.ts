import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type {
  AppEvent,
  AppSnapshot,
  ConversationInfo,
  FavoriteSticker,
  FileTaskInfo,
  GroupInfo,
  LocalInfo,
  MessageInfo,
  PeerInfo,
  StagedAttachment
} from '../../../shared/domain'
import { errorMessage } from '../utils/errors'
import type { BatchSendResult, RichPart } from '../../../shared/ipc'

const PREVIEW_PAGE_SIZE = 10
// 聊天窗口一次只取最近这么多条，向上滚动时再往前翻
const MESSAGE_PAGE_SIZE = 30
const DRAFT_SAVE_DELAY = 400

export const useAppStore = defineStore('app', () => {
  const local = ref<LocalInfo | null>(null)
  const peers = ref<PeerInfo[]>([])
  const conversations = ref<ConversationInfo[]>([])
  const groups = ref<GroupInfo[]>([])
  const favorites = ref<FavoriteSticker[]>([])
  const files = ref<FileTaskInfo[]>([])
  const staged = ref<StagedAttachment[]>([])
  const currentConversationId = ref<string | null>(null)
  const messages = ref<Record<string, MessageInfo[]>>({})
  const previews = ref<Record<string, MessageInfo>>({})
  const loadingMessages = ref<Record<string, boolean>>({})
  // 会话是否还有更早的消息，以及向上翻页的状态
  const hasMoreMessages = ref<Record<string, boolean>>({})
  const loadingOlderMessages = ref<Record<string, boolean>>({})
  // 历史窗口跳转过来时，聊天窗口要滚到并高亮的消息
  const focusMessageId = ref<number | null>(null)
  const readMarks = ref<Record<string, number>>({})
  // 会话 → 输入状态到期时间
  const typing = ref<Record<string, number>>({})
  const loading = ref(false)
  const refreshing = ref(false)
  const sending = ref(false)
  const error = ref('')
  const requestReadReceipts = ref(false)

  const draftTimers = new Map<string, number>()
  const typingTimers = new Map<string, ReturnType<typeof setTimeout>>()
  // 联系人/会话结构变化计数：快照请求期间有新事件时，快照可能已经落后
  let structureRevision = 0
  let initialized = false

  const unreadTotal = computed(() =>
    conversations.value.reduce((total, conversation) => total + Math.max(0, conversation.unread), 0)
  )

  const sortedConversations = computed(() =>
    [...conversations.value].sort((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1
      const leftUnread = left.unread > 0 ? 1 : 0
      const rightUnread = right.unread > 0 ? 1 : 0
      if (leftUnread !== rightUnread) return rightUnread - leftUnread
      if (left.lastMessageAt !== right.lastMessageAt)
        return right.lastMessageAt - left.lastMessageAt
      return left.title.localeCompare(right.title, 'zh-CN')
    })
  )

  const currentConversation = computed(
    () =>
      conversations.value.find((conversation) => conversation.id === currentConversationId.value) ??
      null
  )

  const currentMessages = computed(() => {
    const id = currentConversationId.value
    return id ? (messages.value[id] ?? []) : []
  })

  const currentPeer = computed(() => {
    const conversation = currentConversation.value
    if (!conversation?.peerKey) return null
    return peers.value.find((peer) => peer.key === conversation.peerKey) ?? null
  })

  const currentFiles = computed(() => {
    const id = currentConversationId.value
    return id ? files.value.filter((file) => file.conversationId === id) : []
  })

  const currentGroup = computed(() => {
    const conversation = currentConversation.value
    if (!conversation || conversation.kind !== 'group') return null
    const groupId = conversation.id.startsWith('group:') ? conversation.id.slice(6) : ''
    return groups.value.find((group) => group.id === groupId) ?? null
  })

  const currentStaged = computed(() => {
    const id = currentConversationId.value
    return id ? staged.value.filter((item) => item.conversationId === id) : []
  })

  function reportError(reason: unknown): void {
    error.value = errorMessage(reason)
  }

  function clearError(): void {
    error.value = ''
  }

  function applySnapshot(snapshot: AppSnapshot): void {
    local.value = snapshot.local
    peers.value = snapshot.peers
    conversations.value = snapshot.conversations
    groups.value = snapshot.groups
    files.value = snapshot.files
    staged.value = snapshot.staged
    if (
      currentConversationId.value &&
      !snapshot.conversations.some(
        (conversation) => conversation.id === currentConversationId.value
      )
    ) {
      currentConversationId.value = null
    }
  }

  function upsertConversation(next: ConversationInfo): void {
    const index = conversations.value.findIndex((conversation) => conversation.id === next.id)
    if (index >= 0) {
      const current = conversations.value[index]
      // 草稿只由当前渲染进程写入，事件里的草稿可能落后于本地输入，保留本地值。
      next.draft = current.draft
      conversations.value[index] = next
    } else {
      conversations.value.push(next)
    }
    if (next.id === currentConversationId.value) {
      const unread = next.unread
      next.unread = 0
      if (unread > 0) void markRead(next.id)
    }
  }

  function upsertMessage(message: MessageInfo): void {
    const list = messages.value[message.conversationId]
    if (!list) return
    const index = list.findIndex((item) => item.id === message.id)
    if (index >= 0) list[index] = message
    else {
      list.push(message)
      list.sort((left, right) => left.id - right.id)
    }
  }

  // 对端正在输入：按会话记到期时间，超时自动收起
  function setTyping(conversationId: string, active: boolean): void {
    const timer = typingTimers.get(conversationId)
    if (timer !== undefined) {
      clearTimeout(timer)
      typingTimers.delete(conversationId)
    }
    if (!active) {
      if (typing.value[conversationId] !== undefined) {
        const next = { ...typing.value }
        delete next[conversationId]
        typing.value = next
      }
      return
    }
    typing.value = { ...typing.value, [conversationId]: Date.now() + 5000 }
    typingTimers.set(
      conversationId,
      setTimeout(() => setTyping(conversationId, false), 5000)
    )
  }

  function isTyping(conversationId: string): boolean {
    return (typing.value[conversationId] ?? 0) > Date.now()
  }

  async function notifyTyping(conversationId: string): Promise<void> {
    try {
      await window.api.messages.typing(conversationId)
    } catch {
      // 输入状态只是提示，失败不影响发送
    }
  }

  async function recallMessage(conversationId: string, messageId: number): Promise<void> {
    try {
      await window.api.messages.recall(conversationId, messageId)
    } catch (reason) {
      reportError(reason)
    }
  }

  async function deleteMessage(conversationId: string, messageId: number): Promise<void> {
    try {
      await window.api.messages.delete(conversationId, messageId)
    } catch (reason) {
      reportError(reason)
    }
  }

  async function clearConversation(conversationId: string): Promise<void> {
    try {
      await window.api.conversations.clear(conversationId)
    } catch (reason) {
      reportError(reason)
    }
  }

  async function confirmAction(title: string, message: string): Promise<boolean> {
    try {
      return await window.api.ui.confirm(title, message)
    } catch (reason) {
      reportError(reason)
      return false
    }
  }

  function upsertFile(file: FileTaskInfo): void {
    const index = files.value.findIndex((item) => item.id === file.id)
    if (index >= 0) files.value[index] = file
    else files.value.push(file)
  }

  function handleEvent(event: AppEvent): void {
    if (
      event.type === 'peers' ||
      event.type === 'conversation' ||
      event.type === 'conversation-removed' ||
      event.type === 'group'
    ) {
      structureRevision += 1
    }
    switch (event.type) {
      case 'peers':
        peers.value = event.peers
        break
      case 'local-status':
        if (local.value) local.value = { ...local.value, status: event.status }
        break
      case 'conversation':
        upsertConversation(event.conversation)
        break
      case 'message': {
        const message = event.message
        if (messages.value[message.conversationId]) upsertMessage(message)
        const preview = previews.value[message.conversationId]
        if (!preview || message.id >= preview.id) {
          previews.value = { ...previews.value, [message.conversationId]: message }
        }
        const conversation = conversations.value.find((item) => item.id === message.conversationId)
        if (conversation && message.createdAt > conversation.lastMessageAt) {
          conversation.lastMessageAt = message.createdAt
        }
        if (
          message.conversationId === currentConversationId.value &&
          message.direction === 'in' &&
          document.hasFocus()
        ) {
          void markRead(message.conversationId)
        }
        break
      }
      case 'file':
        upsertFile(event.file)
        break
      case 'staged':
        staged.value = [
          ...staged.value.filter((item) => item.conversationId !== event.conversationId),
          ...event.attachments
        ]
        break
      case 'message-removed': {
        const list = messages.value[event.conversationId]
        if (list !== undefined) {
          messages.value = {
            ...messages.value,
            [event.conversationId]: list.filter((message) => message.id !== event.messageId)
          }
        }
        const preview = previews.value[event.conversationId]
        if (preview !== undefined && preview.id === event.messageId) {
          const next = { ...previews.value }
          delete next[event.conversationId]
          previews.value = next
        }
        break
      }
      case 'messages-cleared': {
        messages.value = { ...messages.value, [event.conversationId]: [] }
        const preview = previews.value[event.conversationId]
        if (preview !== undefined) {
          const next = { ...previews.value }
          delete next[event.conversationId]
          previews.value = next
        }
        break
      }
      case 'typing':
        setTyping(event.conversationId, event.typing)
        break
      case 'conversation-removed': {
        conversations.value = conversations.value.filter((item) => item.id !== event.conversationId)
        if (event.conversationId.startsWith('group:')) {
          const groupId = event.conversationId.slice(6)
          groups.value = groups.value.filter((group) => group.id !== groupId)
        }
        delete messages.value[event.conversationId]
        delete previews.value[event.conversationId]
        if (currentConversationId.value === event.conversationId) {
          currentConversationId.value = null
        }
        break
      }
      case 'group': {
        const index = groups.value.findIndex((group) => group.id === event.group.id)
        if (index >= 0) groups.value[index] = event.group
        else groups.value.push(event.group)
        break
      }
      case 'settings':
        void loadSnapshot()
        break
    }
  }

  async function loadSnapshot(): Promise<void> {
    loading.value = true
    try {
      // 结构事件会在快照返回前后改变联系人/会话；最多重取几次，避免旧快照把新状态覆盖回去
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const revision = structureRevision
        const snapshot = await window.api.state.snapshot()
        // 最后一次即使仍有新事件也用这份快照，避免初始化时永远拿不到完整数据
        if (structureRevision === revision || attempt === 2) {
          applySnapshot(snapshot)
          break
        }
      }
    } catch (reason) {
      reportError(reason)
    } finally {
      loading.value = false
    }
    void refreshPreviews()
  }

  async function refreshPeers(): Promise<void> {
    if (refreshing.value) return
    refreshing.value = true
    try {
      // 主进程会广播联系人并推送 peers/会话事件，直接以事件为准；
      // 再拉一次快照会和这些事件竞争，可能把刚上线的人短暂覆盖成离线
      await window.api.peers.refresh()
      // 主进程用 8 秒同步窗口结算在线状态，动画与之对齐，不要点击后立刻恢复
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, 8000)
      })
    } catch (reason) {
      reportError(reason)
    } finally {
      refreshing.value = false
    }
  }

  async function refreshPreviews(): Promise<void> {
    const targets = conversations.value.filter((conversation) => !previews.value[conversation.id])
    await Promise.all(
      targets.map(async (conversation) => {
        try {
          const page = await window.api.messages.list({
            conversationId: conversation.id,
            limit: PREVIEW_PAGE_SIZE
          })
          let latest: MessageInfo | null = null
          for (const message of page.messages) {
            if (!latest || message.id > latest.id) latest = message
          }
          if (latest) previews.value = { ...previews.value, [conversation.id]: latest }
        } catch (reason) {
          reportError(reason)
        }
      })
    )
  }

  async function initialize(): Promise<void> {
    if (initialized) return
    initialized = true
    try {
      window.api.state.onEvent(handleEvent)
    } catch (reason) {
      reportError(reason)
    }
    await loadSnapshot()
    await loadFavorites()
  }

  async function setStatus(status: number): Promise<void> {
    try {
      await window.api.identity.setStatus(status)
      if (local.value) local.value = { ...local.value, status }
    } catch (reason) {
      reportError(reason)
    }
  }

  function setRequestReadReceipts(value: boolean): void {
    requestReadReceipts.value = value
  }

  async function loadFavorites(): Promise<void> {
    try {
      favorites.value = await window.api.emotions.list()
    } catch (reason) {
      reportError(reason)
    }
  }

  async function addFavorite(fileId: string): Promise<void> {
    try {
      await window.api.emotions.add(fileId)
      await loadFavorites()
    } catch (reason) {
      reportError(reason)
    }
  }

  async function removeFavorite(id: string): Promise<void> {
    try {
      await window.api.emotions.remove(id)
      await loadFavorites()
    } catch (reason) {
      reportError(reason)
    }
  }

  async function stageFavorite(conversationId: string, id: string): Promise<void> {
    try {
      await window.api.emotions.stage(conversationId, id)
    } catch (reason) {
      reportError(reason)
    }
  }

  // 打开会话只取最近一小段，向上滚动时再往前翻
  async function loadMessages(conversationId: string): Promise<void> {
    if (loadingMessages.value[conversationId]) return
    loadingMessages.value = { ...loadingMessages.value, [conversationId]: true }
    try {
      const page = await window.api.messages.list({
        conversationId,
        limit: MESSAGE_PAGE_SIZE
      })
      messages.value[conversationId] = page.messages
      hasMoreMessages.value = { ...hasMoreMessages.value, [conversationId]: page.hasMore }
      const latest = page.messages[page.messages.length - 1]
      const preview = previews.value[conversationId]
      if (latest && (!preview || latest.id > preview.id)) {
        previews.value = { ...previews.value, [conversationId]: latest }
      }
      await markRead(conversationId)
    } catch (reason) {
      reportError(reason)
    } finally {
      loadingMessages.value = { ...loadingMessages.value, [conversationId]: false }
    }
  }

  // 向上翻页：把更早的一段接到当前窗口前面
  async function loadOlderMessages(conversationId: string): Promise<void> {
    if (loadingOlderMessages.value[conversationId]) return
    if (hasMoreMessages.value[conversationId] !== true) return
    const current = messages.value[conversationId] ?? []
    const first = current[0]
    if (first === undefined) return
    loadingOlderMessages.value = { ...loadingOlderMessages.value, [conversationId]: true }
    try {
      const page = await window.api.messages.list({
        conversationId,
        beforeId: first.id,
        limit: MESSAGE_PAGE_SIZE
      })
      const loaded = messages.value[conversationId] ?? []
      const seen = new Set(loaded.map((item) => item.id))
      const older = page.messages.filter((item) => !seen.has(item.id))
      messages.value[conversationId] = [...older, ...loaded]
      hasMoreMessages.value = { ...hasMoreMessages.value, [conversationId]: page.hasMore }
    } catch (reason) {
      reportError(reason)
    } finally {
      loadingOlderMessages.value = { ...loadingOlderMessages.value, [conversationId]: false }
    }
  }

  // 历史窗口点一条消息：不在已加载窗口里就把它前后一段取回来
  async function jumpToMessage(conversationId: string, messageId: number): Promise<void> {
    const current = messages.value[conversationId] ?? []
    if (!current.some((item) => item.id === messageId)) {
      try {
        const around = await window.api.messages.around({
          conversationId,
          messageId,
          limit: MESSAGE_PAGE_SIZE
        })
        const merged = new Map<number, MessageInfo>()
        for (const item of [...current, ...around.messages]) merged.set(item.id, item)
        messages.value[conversationId] = [...merged.values()].sort(
          (left, right) => left.createdAt - right.createdAt || left.id - right.id
        )
        hasMoreMessages.value = {
          ...hasMoreMessages.value,
          [conversationId]: around.hasMore || hasMoreMessages.value[conversationId] === true
        }
      } catch (reason) {
        reportError(reason)
      }
    }
    focusMessageId.value = messageId
  }

  function clearFocusMessage(): void {
    focusMessageId.value = null
  }

  async function selectConversation(id: string | null): Promise<void> {
    currentConversationId.value = id
    focusMessageId.value = null
    if (!id) return
    const conversation = conversations.value.find((item) => item.id === id)
    if (!conversation) return
    if (conversation.unread > 0 && readMarks.value[id] === undefined) {
      readMarks.value = { ...readMarks.value, [id]: conversation.lastReadMessageId }
    }
    conversation.unread = 0
    if (messages.value[id] === undefined) {
      await loadMessages(id)
      return
    }
    await markRead(id)
  }

  // 发送输入框里的图文内容；剩余的文件、文件夹再单独发
  async function sendRich(conversationId: string, parts: RichPart[]): Promise<void> {
    if (sending.value) return
    sending.value = true
    try {
      await window.api.files.sendRich(conversationId, parts)
      if (
        staged.value.some((item) => item.conversationId === conversationId && item.kind !== 'image')
      ) {
        await window.api.files.sendStaged(conversationId)
      }
    } catch (reason) {
      reportError(reason)
    } finally {
      sending.value = false
    }
  }

  // 群发：把 batch: 待发区里的内容交给主进程，按接收人逐个投递
  async function batchSend(
    batchId: string,
    peerKeys: string[],
    parts: RichPart[]
  ): Promise<BatchSendResult> {
    sending.value = true
    try {
      return await window.api.files.batchSend(batchId, peerKeys, parts)
    } finally {
      sending.value = false
    }
  }

  // 发送：待发区的附件按顺序先发出去，再发文字
  async function sendText(text: string): Promise<boolean> {
    const conversationId = currentConversationId.value
    const body = text.trim()
    if (!conversationId || sending.value) return false
    if (body === '' && currentStaged.value.length === 0) return false
    sending.value = true
    try {
      const hasImages = currentStaged.value.some((item) => item.kind === 'image')
      if (currentStaged.value.length > 0) {
        await window.api.files.sendStaged(
          conversationId,
          hasImages && body !== '' ? body : undefined
        )
      }
      if (body !== '' && !hasImages) {
        const result = await window.api.messages.send({ conversationId, text: body })
        upsertMessage(result.message)
        previews.value = { ...previews.value, [conversationId]: result.message }
        const conversation = conversations.value.find((item) => item.id === conversationId)
        if (conversation && result.message.createdAt > conversation.lastMessageAt) {
          conversation.lastMessageAt = result.message.createdAt
        }
      }
      clearDraft(conversationId)
      return true
    } catch (reason) {
      reportError(reason)
      return false
    } finally {
      sending.value = false
    }
  }

  function clearDraft(conversationId: string): void {
    const conversation = conversations.value.find((item) => item.id === conversationId)
    if (conversation) conversation.draft = ''
    const timer = draftTimers.get(conversationId)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      draftTimers.delete(conversationId)
    }
    void persistDraft(conversationId, '')
  }

  async function removeStaged(conversationId: string, id: string): Promise<void> {
    try {
      await window.api.files.removeStaged(conversationId, id)
    } catch (reason) {
      reportError(reason)
    }
  }

  function saveDraft(conversationId: string, draft: string): void {
    const conversation = conversations.value.find((item) => item.id === conversationId)
    if (conversation) conversation.draft = draft
    const timer = draftTimers.get(conversationId)
    if (timer !== undefined) window.clearTimeout(timer)
    draftTimers.set(
      conversationId,
      window.setTimeout(() => {
        draftTimers.delete(conversationId)
        void persistDraft(conversationId, draft)
      }, DRAFT_SAVE_DELAY)
    )
  }

  async function persistDraft(conversationId: string, draft: string): Promise<void> {
    try {
      await window.api.messages.saveDraft(conversationId, draft)
    } catch (reason) {
      reportError(reason)
    }
  }

  async function markRead(conversationId: string): Promise<void> {
    const conversation = conversations.value.find((item) => item.id === conversationId)
    const list = messages.value[conversationId]
    if (!conversation || !list || list.length === 0) return
    const latest = list[list.length - 1]
    conversation.unread = 0
    if (latest.id <= conversation.lastReadMessageId) return
    try {
      await window.api.messages.markRead(conversationId, latest.id)
      conversation.lastReadMessageId = latest.id
    } catch (reason) {
      reportError(reason)
    }
  }

  async function markReadCurrent(): Promise<void> {
    const id = currentConversationId.value
    if (id) await markRead(id)
  }

  async function setPinned(conversationId: string, pinned: boolean): Promise<void> {
    const conversation = conversations.value.find((item) => item.id === conversationId)
    if (!conversation) return
    const previous = conversation.pinned
    conversation.pinned = pinned
    try {
      await window.api.conversations.pin(conversationId, pinned)
    } catch (reason) {
      conversation.pinned = previous
      reportError(reason)
    }
  }

  async function setAlias(peerKey: string, alias: string): Promise<void> {
    const name = alias.trim()
    try {
      await window.api.peers.setAlias(peerKey, name)
    } catch (reason) {
      reportError(reason)
      return
    }
    const peer = peers.value.find((item) => item.key === peerKey)
    if (peer) peer.alias = name
    for (const conversation of conversations.value) {
      if (conversation.peerKey !== peerKey) continue
      conversation.title = name || peer?.name || conversation.title
    }
  }

  // 建群、拉人、踢人、退群、解散：主进程负责发协议，这里只负责刷新界面
  async function createGroup(name: string, memberUserIds: string[]): Promise<void> {
    try {
      const group = await window.api.groups.create(name, [...memberUserIds])
      await loadSnapshot()
      await selectConversation(`group:${group.id}`)
    } catch (reason) {
      reportError(reason)
      throw reason
    }
  }

  async function inviteMembers(groupId: string, memberUserIds: string[]): Promise<void> {
    try {
      await window.api.groups.invite(groupId, [...memberUserIds])
      await loadSnapshot()
    } catch (reason) {
      reportError(reason)
      throw reason
    }
  }

  async function kickMember(groupId: string, userId: string): Promise<void> {
    try {
      await window.api.groups.kick(groupId, userId)
      await loadSnapshot()
    } catch (reason) {
      reportError(reason)
      throw reason
    }
  }

  async function leaveGroup(groupId: string): Promise<void> {
    try {
      await window.api.groups.leave(groupId)
      await loadSnapshot()
    } catch (reason) {
      reportError(reason)
      throw reason
    }
  }

  async function dismissGroup(groupId: string): Promise<void> {
    try {
      await window.api.groups.dismiss(groupId)
      await loadSnapshot()
    } catch (reason) {
      reportError(reason)
      throw reason
    }
  }

  return {
    local,
    peers,
    conversations,
    groups,
    favorites,
    files,
    currentConversationId,
    messages,
    previews,
    loadingMessages,
    hasMoreMessages,
    loadingOlderMessages,
    focusMessageId,
    readMarks,
    typing,
    loading,
    refreshing,
    sending,
    error,
    requestReadReceipts,
    unreadTotal,
    sortedConversations,
    currentConversation,
    currentMessages,
    currentPeer,
    currentGroup,
    currentFiles,
    currentStaged,
    staged,
    initialize,
    loadSnapshot,
    refreshPeers,
    setStatus,
    setRequestReadReceipts,
    selectConversation,
    loadMessages,
    loadOlderMessages,
    jumpToMessage,
    clearFocusMessage,
    sendText,
    sendRich,
    batchSend,
    saveDraft,
    removeStaged,
    markRead,
    markReadCurrent,
    isTyping,
    notifyTyping,
    recallMessage,
    deleteMessage,
    clearConversation,
    confirmAction,
    setPinned,
    setAlias,
    loadFavorites,
    addFavorite,
    removeFavorite,
    stageFavorite,
    createGroup,
    inviteMembers,
    kickMember,
    leaveGroup,
    dismissGroup,
    handleEvent,
    reportError,
    clearError
  }
})
