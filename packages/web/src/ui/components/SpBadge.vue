<script setup lang="ts">
/**
 * Small label: ×N repeats (mono, orange), New (green), Kept, neutral.
 * `label` gives a longer accessible text when the visible one is terse ("×348").
 */
const { tone = "neutral", mono = false, label } = defineProps<{
  tone?: "neutral" | "repeat" | "new" | "warning";
  mono?: boolean;
  label?: string;
}>();
</script>

<template>
  <span class="sp-badge" :class="[`t-${tone}`, { mono }]" :aria-label="label" :role="label ? 'img' : undefined">
    <slot />
  </span>
</template>

<style scoped>
.sp-badge {
  display: inline-flex;
  align-items: center;
  flex: none;
  padding: 1px 7px;
  border-radius: var(--radius-lg);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  line-height: 1.5;
  white-space: nowrap;
}
.mono {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  font-weight: var(--weight-bold);
}
.t-neutral {
  background: var(--color-control-pressed);
  color: var(--color-text-secondary);
}
.t-repeat {
  background: var(--color-repeat-bg);
  color: var(--color-repeat-text);
}
.t-new {
  background: var(--color-success-border);
  color: var(--color-text);
}
.t-warning {
  background: var(--color-error-bg);
  color: var(--color-error-text);
}
</style>
