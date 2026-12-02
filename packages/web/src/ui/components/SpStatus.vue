<script setup lang="ts">
/**
 * Status line: a coloured dot and a short text ("Agent idle · 0.51 % of 3 %").
 * `announce`: the text is a live region (read when it changes).
 */
const { tone = "neutral", pulse = false, announce = false } = defineProps<{
  tone?: "neutral" | "live" | "recording" | "error" | "off";
  pulse?: boolean;
  announce?: boolean;
}>();
</script>

<template>
  <span class="sp-status" :class="`t-${tone}`" :role="announce ? 'status' : undefined">
    <span class="dot" :class="{ pulse }" aria-hidden="true" />
    <span class="text"><slot /></span>
  </span>
</template>

<style scoped>
.sp-status {
  display: inline-flex;
  align-items: center;
  gap: var(--space-4);
  font-size: var(--text-md);
  color: var(--color-text-muted);
  white-space: nowrap;
}
.dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--color-text-faint);
}
.t-live .dot {
  background: var(--color-live);
}
.t-recording .dot,
.t-error .dot {
  background: var(--color-recording);
}
.t-recording .text {
  color: var(--color-warning-text);
  font-weight: var(--weight-semibold);
}
.t-error .text {
  color: var(--color-error-text);
}
.t-off .dot {
  background: transparent;
  box-shadow: 0 0 0 1.5px var(--color-border-strong);
}
.pulse {
  animation: sp-pulse 1.4s var(--easing) infinite;
}
@keyframes sp-pulse {
  50% {
    opacity: 0.35;
  }
}
</style>
