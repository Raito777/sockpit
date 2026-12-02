<script setup lang="ts">
/**
 * Inline SVG icons (no icon font, no request). Decorative by default: the control that holds
 * the icon carries the accessible name. Colour follows `currentColor`.
 */
import { computed } from "vue";

export type IconName =
  | "more"
  | "chevron-down"
  | "search"
  | "play"
  | "pause"
  | "back"
  | "forward"
  | "check"
  | "close"
  | "copy"
  | "stop"
  | "expand"
  | "warning";

const { name, size = 16 } = defineProps<{ name: IconName; size?: number }>();

interface Shape {
  /** filled shapes */
  fill?: string[];
  /** stroked paths */
  stroke?: string[];
  circles?: [number, number, number][];
}

const SHAPES: Record<IconName, Shape> = {
  more: { circles: [[3, 8, 1.5], [8, 8, 1.5], [13, 8, 1.5]] },
  "chevron-down": { stroke: ["m3.5 6 4.5 4.5 4.5-4.5"] },
  search: { stroke: ["M7 2a5 5 0 1 0 0 10A5 5 0 0 0 7 2Z", "m11 11 3.5 3.5"] },
  play: { fill: ["M4 2.5v11l9.5-5.5z"] },
  pause: { fill: ["M3 3a1 1 0 0 1 1-1h1.5a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z", "M9.5 3a1 1 0 0 1 1-1H12a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-1.5a1 1 0 0 1-1-1z"] },
  back: { stroke: ["M8 3 3 8l5 5M13 3 8 8l5 5"] },
  forward: { stroke: ["m3 3 5 5-5 5M8 3l5 5-5 5"] },
  check: { stroke: ["m3 8.5 3.2 3L13 4.5"] },
  close: { stroke: ["m4 4 8 8M12 4l-8 8"] },
  copy: { stroke: ["M5.5 5.5h7v7h-7z", "M3.5 10.5v-7h7"] },
  stop: { fill: ["M4 4h8v8H4z"] },
  expand: { stroke: ["M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9"] },
  warning: { stroke: ["M8 2.5 14 13H2z", "M8 6.5v3", "M8 11.2v.3"] },
};

const shape = computed(() => SHAPES[name]);
</script>

<template>
  <svg class="sp-icon" :width="size" :height="size" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <path v-for="d in shape.fill ?? []" :key="`f${d}`" :d="d" fill="currentColor" />
    <path
      v-for="d in shape.stroke ?? []"
      :key="`s${d}`"
      :d="d"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <circle v-for="([cx, cy, r], i) in shape.circles ?? []" :key="`c${i}`" :cx="cx" :cy="cy" :r="r" fill="currentColor" />
  </svg>
</template>

<style scoped>
.sp-icon {
  flex: none;
  display: block;
}
</style>
