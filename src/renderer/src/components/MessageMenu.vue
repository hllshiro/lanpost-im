<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { Copy, Trash2, Undo2 } from '@lucide/vue'
import type { MessageInfo } from '../../../shared/domain'
import { useAppStore } from '../stores/app'
import { errorMessage } from '../utils/errors'

const props = defineProps<{
  message: MessageInfo
  x: number
  y: number
  // 只有自己发出的消息、且还能撤回时才显示撤回项
  canRecall: boolean
}>()

const emit = defineEmits<{
  close: []
  recall: [message: MessageInfo]
  remove: [message: MessageInfo]
}>()

const MENU_WIDTH = 176
const MENU_HEIGHT = 107

const store = useAppStore()

const position = computed(() => ({
  left: `${Math.max(8, Math.min(props.x, window.innerWidth - MENU_WIDTH - 8))}px`,
  top: `${Math.max(8, Math.min(props.y, window.innerHeight - MENU_HEIGHT - 8))}px`
}))

const copyable = computed(() => props.message.text.trim() !== '')

async function copyText(): Promise<void> {
  const text = props.message.text
  emit('close')
  if (text === '') return
  try {
    await navigator.clipboard.writeText(text)
  } catch (reason) {
    store.reportError(errorMessage(reason))
  }
}

function recall(): void {
  emit('recall', props.message)
  emit('close')
}

function remove(): void {
  emit('remove', props.message)
  emit('close')
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') emit('close')
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <div
    class="menu-layer"
    @click="emit('close')"
    @contextmenu.prevent="emit('close')"
    @wheel="emit('close')"
  >
    <div class="menu" role="menu" :style="position" @click.stop>
      <button class="menu-item" role="menuitem" :disabled="!copyable" @click="copyText">
        <Copy :size="14" :stroke-width="1.8" />
        <span>复制消息</span>
      </button>
      <button v-if="canRecall" class="menu-item" role="menuitem" @click="recall">
        <Undo2 :size="14" :stroke-width="1.8" />
        <span>撤回消息</span>
      </button>
      <button class="menu-item" role="menuitem" @click="remove">
        <Trash2 :size="14" :stroke-width="1.8" />
        <span>删除消息</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.menu-layer {
  position: fixed;
  inset: 0;
  z-index: 110;
}

.menu {
  position: fixed;
  display: flex;
  flex-direction: column;
  width: 176px;
  padding: 4px;
  border-radius: 6px;
  background: #ffffff;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.18);
}

.menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border-radius: 4px;
  color: var(--text);
  font-size: 12.5px;
  text-align: left;
}

.menu-item:hover:not(:disabled) {
  background: var(--hover);
}

.menu-item:disabled {
  color: var(--text-muted);
}
</style>
