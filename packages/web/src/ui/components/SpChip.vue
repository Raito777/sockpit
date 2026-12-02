<script setup lang="ts">
/**
 * Toggle chip: a legend entry that is also a filter (colour dot, label, count).
 * Pressed: coloured border and dot; released: grey.
 */
const pressed = defineModel<boolean>("pressed", { required: true });
const { label, color, count } = defineProps<{
  label: string;
  /** CSS colour of the dot and border when pressed */
  color: string;
  /** count shown after the label */
  count?: string | number;
}>();
</script>

<template>
  <button
    type="button"
    class="sp-chip"
    :aria-pressed="pressed"
    :style="{ '--chip-color': color }"
    @click="pressed = !pressed"
  >
    <span class="dot" aria-hidden="true" />
    {{ label }}
    <span v-if="count !== undefined" class="count">{{ count }}</span>
  </button>
</template>

<style scoped>
.sp-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: var(--control-height);
  padding: 0 var(--space-5);
  border-radius: 16px;
  border: 1px solid var(--color-border-strong);
  background: transparent;
  color: var(--color-text-secondary);
  font-size: var(--text-md);
  white-space: nowrap;
}
.sp-chip[aria-pressed="true"] {
  border-color: var(--chip-color);
  background: var(--color-surface-raised);
  color: var(--color-text);
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--kind-off);
}
[aria-pressed="true"] .dot {
  background: var(--chip-color);
}
.count {
  color: var(--color-text-muted);
}
</style>
