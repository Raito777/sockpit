<script setup lang="ts" generic="T extends string | number">
/**
 * Segmented control: one choice among a few (Live / Replay, 30 s / 5 min, playback speed).
 * Buttons with aria-pressed inside a labelled group.
 */
export interface SegmentedOption<V> {
  value: V;
  label: string;
  /** colour of a dot before the label (a CSS colour or variable) */
  dot?: string;
  disabled?: boolean;
  /** "live": shown green when pressed (the Live mode) */
  tone?: "live";
}

const model = defineModel<T>({ required: true });
const {
  options,
  label,
  size = "md",
  mono = false,
} = defineProps<{
  options: SegmentedOption<T>[];
  /** accessible name of the group */
  label: string;
  size?: "sm" | "md";
  /** monospaced labels (speeds) */
  mono?: boolean;
}>();
</script>

<template>
  <div class="sp-segmented" :class="[`s-${size}`, { mono }]" role="group" :aria-label="label">
    <button
      v-for="o in options"
      :key="String(o.value)"
      type="button"
      class="seg"
      :class="{ live: o.tone === 'live' }"
      :aria-pressed="o.value === model"
      :disabled="o.disabled"
      @click="model = o.value"
    >
      <span v-if="o.dot" class="dot" :style="{ background: o.dot }" aria-hidden="true" />
      {{ o.label }}
    </button>
  </div>
</template>

<style scoped>
.sp-segmented {
  display: inline-flex;
  flex: none;
  padding: 3px;
  gap: 2px;
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  box-shadow: var(--shadow-panel);
}
.seg {
  display: inline-flex;
  align-items: center;
  gap: var(--space-4);
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--color-text-muted);
  white-space: nowrap;
}
.s-md .seg {
  height: 32px;
  padding: 0 var(--space-7);
}
.s-sm .seg {
  height: 26px;
  padding: 0 var(--space-5);
  font-size: var(--text-md);
}
.mono .seg {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
}
.seg:hover:not(:disabled):not([aria-pressed="true"]) {
  color: var(--color-text);
}
.seg[aria-pressed="true"] {
  background: var(--color-control-pressed);
  color: var(--color-text);
  font-weight: var(--weight-semibold);
  box-shadow: inset 0 0 0 1px var(--color-control-pressed-border);
}
.seg.live[aria-pressed="true"] {
  background: var(--color-success-bg);
  color: var(--color-live);
  box-shadow: inset 0 0 0 1px var(--color-success-border);
}
.seg:disabled {
  opacity: 0.6;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
</style>
