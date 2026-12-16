<script setup lang="ts">
import { ref, watch } from 'vue'
import { formatMinutes, parseMinutes } from '../utils/time'

// A minutes value shown and typed as hours and minutes ("2h 46m"). Plain minutes ("166") and
// "2:46" are read too. Saves on Enter or blur; scrolling while focused steps it.
const props = withDefaults(
  defineProps<{
    modelValue?: number
    min?: number
    max?: number
    step?: number
    // Empty means no value (runtime). Otherwise clearing the field puts the last value back.
    optional?: boolean
  }>(),
  { min: 0, step: 5 },
)

const emit = defineEmits<{ 'update:modelValue': [value: number | undefined] }>()

const shown = (value?: number) => (value === undefined ? '' : formatMinutes(value))
const text = ref(shown(props.modelValue))
// While someone is typing, a stored change must not overwrite their text
let typing = false
const onInput = () => {
  typing = true
}

watch(
  () => props.modelValue,
  (value) => {
    if (!typing) text.value = shown(value)
  },
)

const clamp = (value: number) => {
  let next = Math.max(props.min, value)
  if (props.max !== undefined && props.max > 0) next = Math.min(props.max, next)
  return next
}

const commit = () => {
  if (!typing) return
  typing = false
  const parsed = parseMinutes(text.value)
  if (parsed === null) {
    if (props.optional && !text.value.trim()) {
      if (props.modelValue !== undefined) emit('update:modelValue', undefined)
      text.value = ''
    } else {
      text.value = shown(props.modelValue)
    }
    return
  }
  const next = clamp(parsed)
  text.value = shown(next)
  if (next !== props.modelValue) emit('update:modelValue', next)
}

// Focus selects the whole value so typing replaces it. A click's mouseup would clear that
// selection, so the first mouseup after focus is ignored; a second click places the caret.
let keepSelection = false
const selectAll = (event: FocusEvent) => {
  keepSelection = true
  ;(event.target as HTMLInputElement).select()
}
const onMouseUp = (event: MouseEvent) => {
  if (keepSelection) event.preventDefault()
  keepSelection = false
}

const revert = () => {
  typing = false
  text.value = shown(props.modelValue)
}

const onWheel = (event: WheelEvent) => {
  const input = event.currentTarget as HTMLInputElement
  if (document.activeElement !== input) return
  event.preventDefault()
  // Wrappers that also step on scroll must not step a second time
  event.stopPropagation()
  typing = false
  const base = parseMinutes(text.value) ?? props.modelValue ?? props.min
  const next = clamp(base + (event.deltaY < 0 ? props.step : -props.step))
  text.value = shown(next)
  if (next !== props.modelValue) emit('update:modelValue', next)
}
</script>

<template>
  <input
    v-model="text"
    type="text"
    inputmode="text"
    autocomplete="off"
    spellcheck="false"
    title="Type 2h 46m or 166, or scroll to adjust"
    @input="onInput"
    @focus="selectAll"
    @mouseup="onMouseUp"
    @blur="commit"
    @keydown.enter="commit"
    @keydown.esc.prevent="revert"
    @wheel="onWheel"
  />
</template>
