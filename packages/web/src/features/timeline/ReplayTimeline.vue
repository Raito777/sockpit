<script setup lang="ts">
/**
 * Timeline of a recording: the whole recording, the black box before the error shaded, the
 * notable moments under it, and the transport (±5 s, play, speed, jump to the error).
 */
import { computed } from "vue";
import { useSockpitContext } from "../../composables/useSockpit.js";
import { clock } from "../../data/describe.js";
import { SpButton, SpIcon, SpPanel, SpSegmented } from "../../ui/index.js";
import KindChips from "./KindChips.vue";
import TimelineChart, { type TimelineMark, type TimelineSpan } from "./TimelineChart.vue";
import { notableMoments, offsetText, seriesBetween, timeTicks, triggersOf } from "./model.js";

const s = useSockpitContext();

/** read through `version`: the list is modified in place */
const events = () => (void s.version.value, s.recording.value.events);
const from = computed(() => events()[0]?.t ?? 0);
const to = computed(() => Math.max(from.value + 1_000, events().at(-1)?.t ?? 0));
const points = computed(() => (void s.version.value, seriesBetween(s.recording.value, from.value, to.value)));
const ticks = computed(() => timeTicks(from.value, to.value, 5));
const triggers = computed(() => (void s.version.value, triggersOf(s.recording.value)));
const firstError = computed(() => triggers.value[0]);

const marks = computed<TimelineMark[]>(() =>
  triggers.value.map((e, i) => ({ key: `t${i}`, t: e.t, label: i === 0 ? `Error · ${clock(e.t)}` : "", tone: "error" })),
);
const spans = computed<TimelineSpan[]>(() => {
  const e = firstError.value;
  if (!e || e.t - from.value < 2_000) return [];
  return [{ key: "box", from: from.value, to: e.t, label: `Black box: ${Math.round((e.t - from.value) / 1000)} s kept before the error` }];
});
const moments = computed(() => (void s.version.value, notableMoments(s.recording.value)));

const cursor = computed(() => s.cursor.value ?? to.value);
const valueText = computed(() => {
  const e = firstError.value;
  const base = clock(cursor.value);
  if (!e) return base;
  const d = cursor.value - e.t;
  return `${base}, ${d === 0 ? "at the error" : `${offsetText(Math.abs(d)).replace(/^[+−]/, "")} ${d < 0 ? "before" : "after"} the error`}`;
});

const hidden = computed(() => (["in", "out", "bcast"] as const).filter((k) => !s.filters.groups.value[k]));

const SPEEDS = [
  { value: 0.25, label: "×0.25" },
  { value: 1, label: "×1" },
  { value: 4, label: "×4" },
];
const speed = computed({ get: () => s.speed.value, set: (v: number) => (s.speed.value = v) });

/** A label near an end is aligned to it rather than centred (it would be cut). */
function tickStyle(t: number) {
  const x = ((t - from.value) / Math.max(1, to.value - from.value)) * 100;
  return { left: `${x}%`, transform: x < 4 ? "none" : x > 96 ? "translateX(-100%)" : "translateX(-50%)" };
}

function jumpToError() {
  if (firstError.value) s.select(firstError.value);
}
function openMoment(m: (typeof moments.value)[number]) {
  if (m.event) s.select(m.event);
  else s.seek(m.t);
}
</script>

<template>
  <SpPanel label="Timeline">
    <div class="top">
      <KindChips />
      <span class="hint">Messages per second · click or drag, or use ← →</span>
    </div>

    <TimelineChart
      :points="points"
      :from="from"
      :to="to"
      :cursor="cursor"
      :marks="marks"
      :spans="spans"
      :hidden="hidden"
      label="Playhead"
      :value-text="valueText"
      @seek="s.seek"
    />
    <div class="ticks" aria-hidden="true">
      <span v-for="t in ticks" :key="t.t" :style="tickStyle(t.t)">{{ t.label }}</span>
    </div>

    <ul v-if="moments.length" class="moments" aria-label="Notable moments">
      <li v-for="m in moments" :key="m.key">
        <button type="button" class="moment" :class="`t-${m.tone}`" @click="openMoment(m)">
          <span class="offset">{{ m.offset }}</span>{{ m.text }}
        </button>
      </li>
    </ul>

    <div class="transport">
      <SpButton icon-only label="Back 5 seconds" @click="s.playback.step(-5_000)"><SpIcon name="back" /></SpButton>
      <SpButton icon-only round variant="solid" size="lg" :label="s.playing.value ? 'Pause' : 'Play'" @click="s.playback.togglePlay()">
        <SpIcon :name="s.playing.value ? 'pause' : 'play'" />
      </SpButton>
      <SpButton icon-only label="Forward 5 seconds" @click="s.playback.step(5_000)"><SpIcon name="forward" /></SpButton>
      <SpSegmented v-model="speed" label="Speed" mono :options="SPEEDS" />
      <span class="now">{{ clock(cursor) }}</span>
      <SpButton v-if="firstError" variant="ghost" tone="warning" @click="jumpToError">Jump to the error</SpButton>
      <span class="keys">Space play · ← → step · J error · / filter</span>
    </div>
  </SpPanel>
</template>

<style scoped>
.top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-5);
}
.hint,
.keys {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.ticks {
  position: relative;
  height: 20px;
  margin-top: var(--space-5);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.ticks span {
  position: absolute;
  white-space: nowrap;
}
.moments {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-4);
  margin-top: var(--space-4);
  padding: 0;
  list-style: none;
}
.moment {
  display: flex;
  align-items: baseline;
  gap: var(--space-4);
  padding: var(--space-3) var(--space-5);
  border: 0;
  border-radius: var(--radius-md);
  background: var(--color-surface-raised);
  font-size: var(--text-md);
  text-align: left;
}
.moment:hover {
  background: var(--color-control-pressed);
}
.moment.t-error {
  background: var(--color-error-bg);
  color: var(--color-repeat-text);
  font-weight: var(--weight-semibold);
}
.offset {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}
.t-error .offset {
  color: inherit;
}
.transport {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-5);
  margin-top: var(--space-7);
  padding-top: var(--space-6);
  border-top: 1px solid var(--color-border);
}
.now {
  margin-left: var(--space-2);
  font-family: var(--font-mono);
  font-size: var(--text-lg);
  font-weight: var(--weight-medium);
}
.keys {
  margin-left: auto;
}
</style>
