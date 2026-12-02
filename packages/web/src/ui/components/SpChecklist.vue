<script setup lang="ts">
/**
 * Ordered steps with their state: done (check), active (pulsing dot), pending (ring), failed.
 * The state is also given as text to screen readers.
 */
import SpIcon from "./SpIcon.vue";

export interface ChecklistItem {
  key: string;
  label: string;
  /** monospaced detail after the label (an address) */
  detail?: string;
  state: "done" | "active" | "pending" | "failed";
}

const { items } = defineProps<{ items: ChecklistItem[] }>();
const STATE_TEXT: Record<ChecklistItem["state"], string> = { done: "done", active: "in progress", pending: "waiting", failed: "failed" };
</script>

<template>
  <ol class="sp-checklist">
    <li v-for="item in items" :key="item.key" :class="item.state">
      <span class="mark" aria-hidden="true">
        <SpIcon v-if="item.state === 'done'" name="check" />
        <SpIcon v-else-if="item.state === 'failed'" name="close" />
        <span v-else class="dot" />
      </span>
      <span>
        {{ item.label }}
        <code v-if="item.detail" class="detail">{{ item.detail }}</code>
        <span class="visually-hidden">({{ STATE_TEXT[item.state] }})</span>
      </span>
    </li>
  </ol>
</template>

<style scoped>
.sp-checklist {
  list-style: none;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  font-size: var(--text-base);
}
li {
  display: flex;
  align-items: center;
  gap: var(--space-6);
  color: var(--color-text-muted);
}
li.active {
  color: var(--color-text);
}
li.failed {
  color: var(--color-error-text);
}
.mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
}
.done .mark {
  color: var(--color-success);
}
.dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  box-shadow: 0 0 0 1.5px var(--color-border-strong);
}
.active .dot {
  background: var(--color-text);
  box-shadow: none;
  animation: sp-pulse 1.2s var(--easing) infinite;
}
.detail {
  font-size: var(--text-md);
}
@keyframes sp-pulse {
  50% {
    opacity: 0.3;
  }
}
</style>
