<script setup lang="ts">
/**
 * Small activity curve (values 0–1, left to right) with an optional marker (position 0–1).
 * Decorative: the text next to it carries the information.
 */
import { computed } from "vue";

const {
  values,
  marker,
  color = "var(--color-text-faint)",
  markerColor = "var(--color-error)",
  height = 28,
} = defineProps<{
  values: readonly number[];
  /** position of the marker, 0 (start) to 1 (end); none if undefined */
  marker?: number | null;
  color?: string;
  markerColor?: string;
  height?: number;
}>();

const W = 220;
const points = computed(() => {
  const n = values.length;
  if (n < 2) return "";
  return values.map((v, i) => `${((i / (n - 1)) * W).toFixed(1)},${(height - 2 - Math.min(1, Math.max(0, v)) * (height - 4)).toFixed(1)}`).join(" ");
});
const markerX = computed(() => (marker === undefined || marker === null ? null : (Math.min(1, Math.max(0, marker)) * W).toFixed(1)));
</script>

<template>
  <svg class="sp-sparkline" :viewBox="`0 0 ${W} ${height}`" preserveAspectRatio="none" :style="{ height: `${height}px` }" aria-hidden="true">
    <polyline v-if="points" fill="none" :stroke="color" stroke-width="1.5" vector-effect="non-scaling-stroke" :points="points" />
    <line v-if="markerX !== null" :x1="markerX" :x2="markerX" y1="0" :y2="height" :stroke="markerColor" stroke-width="2" vector-effect="non-scaling-stroke" />
  </svg>
</template>

<style scoped>
.sp-sparkline {
  display: block;
  width: 100%;
}
</style>
