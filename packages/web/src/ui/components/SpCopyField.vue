<script setup lang="ts">
/**
 * A value to copy (an address, a command) with its Copy button.
 * Multi-line values (`block`) keep their line breaks. The result is announced.
 */
import { computed } from "vue";
import { useClipboard } from "../composables/useClipboard.js";

const { value, label, block = false } = defineProps<{
  value: string;
  /** what is copied, for the button's accessible name: "Copy the MCP address" */
  label: string;
  block?: boolean;
}>();

const { state, copy } = useClipboard();
const text = computed(() => (state.value === "copied" ? "Copied" : state.value === "failed" ? "Copy failed" : "Copy"));
</script>

<template>
  <div class="sp-copy" :class="{ block }">
    <code class="value">{{ value }}</code>
    <button type="button" class="copy" :aria-label="state === 'idle' ? label : undefined" @click="copy(value)">
      <span aria-live="polite">{{ text }}</span>
    </button>
  </div>
</template>

<style scoped>
.sp-copy {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  min-width: 0;
  padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
  box-shadow: 0 0 0 1px var(--color-border-strong);
}
.value {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-sm);
  color: var(--color-text);
}
.block {
  align-items: flex-start;
}
.block .value {
  padding: var(--space-2) 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: var(--leading-relaxed);
}
.copy {
  flex: none;
  padding: var(--space-3) var(--space-5);
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--color-control);
  font-size: var(--text-md);
}
.copy:hover {
  background: var(--color-control-pressed-border);
}
</style>
