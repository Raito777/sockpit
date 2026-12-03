<script setup lang="ts">
/**
 * The timeline: messages per second for each kind (solid, dashed, dotted lines: colour is never
 * the only cue), shaded spans (the black box), marks (errors, recording start) and the playhead.
 *
 * It is a slider: click or drag to move the playhead; with the keyboard, ← → move it by one
 * second (Shift: ten), Home and End go to the ends. Drawn in SVG: a few hundred points at most.
 */
import { computed, ref } from "vue";
import { clock } from "../../data/describe.js";
import type { SeriesPoint } from "./model.js";

export interface TimelineMark {
  key: string;
  t: number;
  label: string;
  tone: "error" | "recording" | "neutral";
}
export interface TimelineSpan {
  key: string;
  from: number;
  to: number;
  label?: string;
}

const {
  points,
  from,
  to,
  cursor,
  marks = [],
  spans = [],
  height = 128,
  label,
  valueText,
  hidden = [],
} = defineProps<{
  points: SeriesPoint[];
  /** time window shown (ms) */
  from: number;
  to: number;
  /** playhead (ms); null: none (following live) */
  cursor: number | null;
  marks?: TimelineMark[];
  spans?: TimelineSpan[];
  height?: number;
  /** accessible name of the slider */
  label: string;
  /** spoken value of the slider */
  valueText: string;
  /** series not drawn (their chip is off) */
  hidden?: ("in" | "out" | "bcast")[];
}>();
const emit = defineEmits<{ seek: [t: number] }>();

const W = 1000;
const area = ref<HTMLDivElement | null>(null);
const span = computed(() => Math.max(1, to - from));
const pct = (t: number) => ((t - from) / span.value) * 100;
const inView = (t: number) => t >= from && t <= to;

const yMax = computed(() => {
  let m = 1;
  for (const p of points) m = Math.max(m, p.in, p.out, p.bcast);
  return m * 1.15;
});

const SERIES = [
  { key: "bcast", color: "var(--kind-bcast)", dash: "7 4" },
  { key: "in", color: "var(--kind-in)", dash: "" },
  { key: "out", color: "var(--kind-out)", dash: "2 3" },
] as const;

const lines = computed(() =>
  SERIES.filter((s) => !hidden.includes(s.key)).map((s) => {
    // A point stands for its second: drawn at its middle.
    const xy = points.map((p) => [((p.t + 500 - from) / span.value) * W, height - 2 - (p[s.key] / yMax.value) * (height - 10)]);
    // The curve runs to both edges of the chart: the first and last values are held flat up to
    // them (live, the second in progress is left out, which otherwise leaves a gap on the right).
    if (xy.length) {
      if (xy[0][0] > 0) xy.unshift([0, xy[0][1]]);
      if (xy[xy.length - 1][0] < W) xy.push([W, xy[xy.length - 1][1]]);
    }
    return { ...s, points: xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ") };
  }),
);

const visibleMarks = computed(() => marks.filter((m) => inView(m.t)));
const visibleSpans = computed(() =>
  spans.filter((s) => s.to > from && s.from < to).map((s) => ({ ...s, left: pct(Math.max(from, s.from)), width: pct(Math.min(to, s.to)) - pct(Math.max(from, s.from)) })),
);
const head = computed(() => (cursor !== null && inView(cursor) ? pct(cursor) : null));

/* ----- Pointer and keyboard ----- */

let dragging = false;
function timeAt(clientX: number): number {
  const r = area.value!.getBoundingClientRect();
  const x = Math.min(1, Math.max(0, (clientX - r.left) / Math.max(1, r.width)));
  return Math.round(from + x * span.value);
}
function onDown(ev: PointerEvent) {
  if (ev.button !== 0) return;
  dragging = true;
  (ev.currentTarget as HTMLElement).setPointerCapture?.(ev.pointerId);
  emit("seek", timeAt(ev.clientX));
}
function onMove(ev: PointerEvent) {
  if (dragging) emit("seek", timeAt(ev.clientX));
}
function onUp() {
  dragging = false;
}
function onKey(ev: KeyboardEvent) {
  const at = cursor ?? to;
  const step = ev.shiftKey ? 10_000 : 1_000;
  let t: number | undefined;
  if (ev.key === "ArrowLeft" || ev.key === "ArrowDown") t = at - step;
  else if (ev.key === "ArrowRight" || ev.key === "ArrowUp") t = at + step;
  else if (ev.key === "Home") t = from;
  else if (ev.key === "End") t = to;
  else if (ev.key === "PageUp") t = at - 30_000;
  else if (ev.key === "PageDown") t = at + 30_000;
  if (t === undefined) return;
  ev.preventDefault();
  emit("seek", Math.min(to, Math.max(from, t)));
}
</script>

<template>
  <div
    ref="area"
    class="chart"
    role="slider"
    tabindex="0"
    :aria-label="label"
    aria-orientation="horizontal"
    :aria-valuemin="Math.round(from / 1000)"
    :aria-valuemax="Math.round(to / 1000)"
    :aria-valuenow="Math.round((cursor ?? to) / 1000)"
    :aria-valuetext="valueText"
    :style="{ height: `${height}px` }"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerup="onUp"
    @pointercancel="onUp"
    @keydown="onKey"
  >
    <div v-for="sp in visibleSpans" :key="sp.key" class="span" :style="{ left: `${sp.left}%`, width: `${sp.width}%` }" aria-hidden="true">
      <span v-if="sp.label" class="span-label">{{ sp.label }}</span>
    </div>
    <svg class="lines" :viewBox="`0 0 ${W} ${height}`" preserveAspectRatio="none" aria-hidden="true">
      <line x1="0" :x2="W" :y1="height - 1" :y2="height - 1" class="base" vector-effect="non-scaling-stroke" />
      <polyline
        v-for="l in lines"
        :key="l.key"
        fill="none"
        :stroke="l.color"
        :stroke-dasharray="l.dash || undefined"
        stroke-width="1.8"
        stroke-linejoin="round"
        vector-effect="non-scaling-stroke"
        :points="l.points"
      />
    </svg>
    <template v-for="m in visibleMarks" :key="m.key">
      <span class="mark" :class="`t-${m.tone}`" :style="{ left: `${pct(m.t)}%` }" aria-hidden="true" />
      <span class="mark-label" :class="[`t-${m.tone}`, { flip: pct(m.t) > 70 }]" :style="{ left: `${pct(m.t)}%` }" aria-hidden="true">{{ m.label }}</span>
    </template>
    <template v-if="head !== null">
      <span class="head" :style="{ left: `${head}%` }" aria-hidden="true" />
      <span class="knob" :style="{ left: `${head}%` }" aria-hidden="true" />
    </template>
    <span class="visually-hidden">{{ cursor !== null ? clock(cursor) : "" }}</span>
  </div>
</template>

<style scoped>
.chart {
  position: relative;
  border-radius: var(--radius-sm);
  cursor: pointer;
  touch-action: none;
  user-select: none;
}
.lines {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
}
.base {
  stroke: var(--color-border);
}
.span {
  position: absolute;
  top: 0;
  bottom: 0;
  background: color-mix(in srgb, var(--color-error) 7%, transparent);
}
.span-label {
  position: absolute;
  left: var(--space-5);
  top: var(--space-3);
  font-size: var(--text-sm);
  color: var(--color-text-muted);
  white-space: nowrap;
}
.mark {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  margin-left: -1px;
  background: var(--color-text-faint);
}
.mark.t-error {
  background: var(--color-error);
}
.mark.t-recording {
  width: 0;
  border-left: 1px dashed var(--color-warning);
  background: none;
}
.mark-label {
  position: absolute;
  top: var(--space-3);
  margin-left: var(--space-4);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-text-muted);
  white-space: nowrap;
}
.mark-label.flip {
  transform: translateX(calc(-100% - 2 * var(--space-4)));
}
.mark-label.t-error {
  color: var(--color-error-text);
}
.mark-label.t-recording {
  color: var(--color-warning-text);
  top: auto;
  bottom: var(--space-3);
}
.head {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  margin-left: -1px;
  background: var(--color-text);
  pointer-events: none;
}
.knob {
  position: absolute;
  bottom: -6px;
  width: 14px;
  height: 14px;
  margin-left: -7px;
  border-radius: 50%;
  background: var(--color-text);
  box-shadow: 0 0 0 3px var(--color-surface);
  pointer-events: none;
}
</style>
