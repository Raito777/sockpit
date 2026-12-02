<script setup lang="ts">
/**
 * Search field with its icon. The label is read by screen readers only (the placeholder is
 * not a label). `focus()` is exposed for the "/" shortcut; Escape clears the field.
 */
import { ref, useId } from "vue";
import SpIcon from "./SpIcon.vue";

const model = defineModel<string>({ required: true });
const { label, placeholder } = defineProps<{ label: string; placeholder?: string }>();

const input = ref<HTMLInputElement | null>(null);
const id = useId();

function onKey(ev: KeyboardEvent) {
  if (ev.key === "Escape" && model.value) {
    ev.stopPropagation();
    model.value = "";
  }
}

defineExpose({ focus: () => input.value?.focus() });
</script>

<template>
  <div class="sp-search">
    <SpIcon name="search" :size="14" />
    <label :for="id" class="visually-hidden">{{ label }}</label>
    <input :id="id" ref="input" v-model="model" type="search" :placeholder="placeholder" autocomplete="off" spellcheck="false" @keydown="onKey" />
  </div>
</template>

<style scoped>
.sp-search {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  min-width: 0;
  height: 36px;
  padding: 0 var(--space-5);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
  box-shadow: 0 0 0 1px var(--color-border-strong);
  color: var(--color-text-muted);
}
.sp-search:focus-within {
  box-shadow: 0 0 0 2px var(--color-focus);
}
input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--color-text);
  font-size: var(--text-md);
}
input::-webkit-search-cancel-button {
  filter: invert(0.7);
}
</style>
