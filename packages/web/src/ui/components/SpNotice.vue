<script setup lang="ts">
/**
 * Inline message announced to screen readers: confirmation ("Saved a recording…"),
 * warning or error. Optional action in the `action` slot; optional close button.
 */
import SpIcon from "./SpIcon.vue";

const { tone = "success", dismissible = false } = defineProps<{
  tone?: "success" | "info" | "warning";
  dismissible?: boolean;
}>();
const emit = defineEmits<{ dismiss: [] }>();
</script>

<template>
  <div class="sp-notice" :class="`t-${tone}`" role="status">
    <SpIcon v-if="tone === 'success'" name="check" class="icon" />
    <SpIcon v-else-if="tone === 'warning'" name="warning" class="icon" />
    <span class="text"><slot /></span>
    <slot name="action" />
    <button v-if="dismissible" type="button" class="close" aria-label="Dismiss" @click="emit('dismiss')">
      <SpIcon name="close" :size="14" />
    </button>
  </div>
</template>

<style scoped>
.sp-notice {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-4) var(--space-5);
  padding: var(--space-4) var(--space-6);
  border-radius: var(--radius-md);
  font-size: var(--text-md);
}
.t-success {
  background: var(--color-success-bg);
  box-shadow: inset 0 0 0 1px var(--color-success-border);
}
.t-success .icon {
  color: var(--color-success);
}
.t-info {
  background: var(--color-surface-raised);
}
.t-warning {
  background: var(--color-error-bg);
  color: var(--color-repeat-text);
}
.text {
  flex: 1;
  min-width: 0;
}
.close {
  display: inline-flex;
  padding: var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-muted);
}
.close:hover {
  color: var(--color-text);
}
</style>
