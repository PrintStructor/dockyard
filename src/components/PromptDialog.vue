<script setup>
import { ref, watch } from 'vue'
import { Loader2, MessageSquare, X } from '@lucide/vue'
import { t } from '../i18n.mjs'

const props = defineProps({
  prompt: { type: Object, default: null },
  busy: Boolean,
  inline: { type: Boolean, default: false },
})

const emit = defineEmits(['action', 'dismiss'])

const dialogEl = ref(null)
const activeGcode = ref('')

watch(
  [() => props.prompt?.open, () => props.inline],
  ([isOpen, isInline]) => {
    if (isInline) {
      if (dialogEl.value?.open) dialogEl.value.close()
      return
    }
    if (isOpen) {
      if (!dialogEl.value?.open) dialogEl.value?.showModal()
    } else if (dialogEl.value?.open) {
      dialogEl.value.close()
    }
  },
  { flush: 'post', immediate: true },
)

watch(
  () => props.busy,
  isBusy => {
    if (!isBusy) activeGcode.value = ''
  },
)

function triggerAction(gcode) {
  if (props.busy) return
  activeGcode.value = gcode
  emit('action', gcode)
}

function handleDismiss() {
  if (props.busy) return
  emit('dismiss')
}

function buttonClass(style) {
  if (style === 'primary') return 'primary-control'
  if (style === 'error') return 'danger-button'
  if (style === 'warning') return 'confirm-button'
  return 'subtle-button'
}
</script>

<template>
  <div
    v-if="inline && prompt?.open"
    class="touch-overlay touch-prompt-overlay"
    role="dialog"
    aria-modal="true"
    :aria-label="prompt?.title || t('Klipper-Dialog')"
    @click.self="handleDismiss"
  >
    <div class="touch-sheet touch-prompt-sheet">
      <header class="touch-sheet-head">
        <div class="klipper-prompt-title">
          <MessageSquare :size="18" />
          <h2>{{ prompt.title || 'Klipper' }}</h2>
        </div>
        <button
          type="button"
          class="touch-sheet-close"
          :disabled="busy"
          :aria-label="t('Schließen')"
          @click="handleDismiss"
        >
          <X :size="20" />
        </button>
      </header>

      <div class="klipper-prompt-body touch-prompt-body">
        <template v-for="(item, idx) in prompt.items" :key="idx">
          <p v-if="item.kind === 'text'" class="klipper-prompt-text">{{ item.text }}</p>
          <div v-else-if="item.kind === 'group'" class="klipper-prompt-group">
            <button
              v-for="(btn, bIdx) in item.buttons"
              :key="`${idx}-${bIdx}`"
              type="button"
              class="touch-action-btn"
              :class="buttonClass(btn.style)"
              :disabled="busy"
              @click="triggerAction(btn.gcode)"
            >
              <Loader2 v-if="busy && activeGcode === btn.gcode" :size="16" class="spin" />
              {{ btn.label }}
            </button>
          </div>
          <button
            v-else-if="item.kind === 'button'"
            type="button"
            class="klipper-prompt-full-btn touch-action-btn"
            :class="buttonClass(item.style)"
            :disabled="busy"
            @click="triggerAction(item.gcode)"
          >
            <Loader2 v-if="busy && activeGcode === item.gcode" :size="16" class="spin" />
            {{ item.label }}
          </button>
        </template>
      </div>

      <footer v-if="prompt.footerButtons?.length" class="klipper-prompt-foot touch-prompt-foot">
        <button
          v-for="(btn, fIdx) in prompt.footerButtons"
          :key="fIdx"
          type="button"
          class="touch-action-btn"
          :class="buttonClass(btn.style)"
          :disabled="busy"
          @click="triggerAction(btn.gcode)"
        >
          <Loader2 v-if="busy && activeGcode === btn.gcode" :size="16" class="spin" />
          {{ btn.label }}
        </button>
      </footer>
    </div>
  </div>

  <dialog
    v-else-if="!inline"
    ref="dialogEl"
    class="klipper-prompt-dialog"
    :aria-label="prompt?.title || t('Klipper-Dialog')"
    @cancel.prevent="handleDismiss"
  >
    <template v-if="prompt?.open">
      <header class="klipper-prompt-head">
        <div class="klipper-prompt-title">
          <MessageSquare :size="16" />
          <h2>{{ prompt.title || 'Klipper' }}</h2>
        </div>
        <button
          type="button"
          class="icon-button"
          :disabled="busy"
          :aria-label="t('Schließen')"
          @click="handleDismiss"
        >
          <X :size="16" />
        </button>
      </header>

      <div class="klipper-prompt-body">
        <template v-for="(item, idx) in prompt.items" :key="idx">
          <p v-if="item.kind === 'text'" class="klipper-prompt-text">{{ item.text }}</p>
          <div v-else-if="item.kind === 'group'" class="klipper-prompt-group">
            <button
              v-for="(btn, bIdx) in item.buttons"
              :key="`${idx}-${bIdx}`"
              type="button"
              :class="buttonClass(btn.style)"
              :disabled="busy"
              @click="triggerAction(btn.gcode)"
            >
              <Loader2 v-if="busy && activeGcode === btn.gcode" :size="14" class="spinning" />
              {{ btn.label }}
            </button>
          </div>
          <button
            v-else-if="item.kind === 'button'"
            type="button"
            class="klipper-prompt-full-btn"
            :class="buttonClass(item.style)"
            :disabled="busy"
            @click="triggerAction(item.gcode)"
          >
            <Loader2 v-if="busy && activeGcode === item.gcode" :size="14" class="spinning" />
            {{ item.label }}
          </button>
        </template>
      </div>

      <footer v-if="prompt.footerButtons?.length" class="klipper-prompt-foot">
        <button
          v-for="(btn, fIdx) in prompt.footerButtons"
          :key="fIdx"
          type="button"
          :class="buttonClass(btn.style)"
          :disabled="busy"
          @click="triggerAction(btn.gcode)"
        >
          <Loader2 v-if="busy && activeGcode === btn.gcode" :size="14" class="spinning" />
          {{ btn.label }}
        </button>
      </footer>
    </template>
  </dialog>
</template>
