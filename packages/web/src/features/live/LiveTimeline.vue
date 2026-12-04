<script setup lang="ts">
/**
 * Timeline of the live traffic: the last 30 seconds, or the collector's whole black box (5 min,
 * fetched when asked). Hold the view to look at a moment; Freeze saves the last 5 minutes as a
 * recording; Record starts one (10 minutes at most, or until Stop).
 */
import { computed, ref, watch } from "vue";
import { useSockpitContext } from "../../composables/useSockpit.js";
import { clock } from "../../data/describe.js";
import { formatBytes } from "../../data/describe.js";
import type { SessionInfo } from "../../data/live.js";
import { indexAt } from "../../data/recording.js";
import { SpButton, SpIcon, SpNotice, SpPanel, SpSegmented } from "../../ui/index.js";
import KindChips from "../timeline/KindChips.vue";
import TimelineChart, { type TimelineMark } from "../timeline/TimelineChart.vue";
import { relativeTicks, seriesBetween } from "../timeline/model.js";
import { hms, num, spanText } from "../recordings/format.js";

const s = useSockpitContext();

type Range = "30s" | "5min";
const range = ref<Range>("30s");
const RANGES = [
  { value: "30s" as const, label: "30 s" },
  { value: "5min" as const, label: "5 min" },
];
const spanMs = computed(() => (range.value === "30s" ? 30_000 : Math.min(s.connection.blackBoxMs.value, 300_000)));
const loading = ref(false);
watch(range, async (r) => {
  if (r !== "5min") return;
  loading.value = true;
  await s.loadBlackBox();
  loading.value = false;
});

/** read through `version`: the list is modified in place */
const events = () => (void s.version.value, s.recording.value.events);
/** "now": the newest event (the game's clock, not the page's) */
const to = computed(() => events().at(-1)?.t ?? Date.now());
const from = computed(() => to.value - spanMs.value);
const points = computed(() => (void s.version.value, seriesBetween(s.recording.value, from.value, to.value, { liveEdge: true })));
const ticks = computed(() => relativeTicks(spanMs.value));
const hidden = computed(() => (["in", "out", "bcast"] as const).filter((k) => !s.filters.groups.value[k]));

const rec = computed(() => s.library.recordingSession.value);
const marks = computed<TimelineMark[]>(() => {
  const out: TimelineMark[] = [];
  const list = events();
  for (let i = indexAt(list, from.value); i < list.length; i++) {
    const e = list[i];
    if (e.k !== "trigger") continue;
    out.push({ key: `e${e.t}`, t: e.t, label: `Error · ${spanText(to.value - e.t)} ago`, tone: "error" });
  }
  const r = rec.value;
  if (r) out.push({ key: "rec", t: Math.max(from.value, r.startedAt), label: `Recording since ${hms(r.startedAt)}`, tone: "recording" });
  return out;
});

const cursor = computed(() => (s.live.value ? to.value : s.cursor.value));
const valueText = computed(() => (s.live.value ? "now, following live" : `${clock(s.cursor.value ?? to.value)}, held`));

/* ----- Actions ----- */

const saved = ref<SessionInfo | null>(null);
const busy = ref(false);
async function freeze() {
  busy.value = true;
  const x = await s.freeze();
  busy.value = false;
  if (x) saved.value = x;
}
async function record() {
  busy.value = true;
  await s.startRecording();
  busy.value = false;
}
async function stop() {
  busy.value = true;
  await s.stopRecording();
  busy.value = false;
}
const savedInfo = computed(() => {
  const x = saved.value && (s.library.sessions.value.find((y) => y.id === saved.value!.id) ?? saved.value);
  if (!x) return "";
  return `Saved a recording of the last ${spanText((x.endedAt ?? x.startedAt) - x.startedAt)} · ${num(x.events)} messages${x.bytes !== undefined ? ` · ${formatBytes(x.bytes)}` : ""}`;
});
const fake = computed(() => s.source.value === "fake");
/** Freeze and Record: with a collector, or a transport that records the fake game (online demo) */
const about = s.library.transport.about;
const canRecord = computed(() => !fake.value || !!about?.records);
</script>

<template>
  <SpPanel label="Timeline">
    <div class="top">
      <KindChips />
      <SpSegmented v-model="range" label="Time range" size="sm" :options="RANGES" />
    </div>

    <TimelineChart
      :points="points"
      :from="from"
      :to="to"
      :cursor="cursor"
      :marks="marks"
      :hidden="hidden"
      :height="112"
      label="Look back in time"
      :value-text="valueText"
      @seek="s.seek"
    />
    <div class="ticks" aria-hidden="true">
      <span v-for="t in ticks" :key="t.offset" :style="{ left: `${((t.offset + spanMs) / spanMs) * 100}%` }">{{ t.label }}</span>
      <span class="now">now · {{ hms(to) }}</span>
    </div>
    <p v-if="loading" class="loading" role="status">Loading the collector's last 5 minutes…</p>

    <div class="controls">
      <SpButton :pressed="!s.live.value" @click="s.live.value ? s.pause() : s.goLive()">
        <SpIcon :name="s.live.value ? 'pause' : 'play'" :size="14" />{{ s.live.value ? "Hold the view" : "Back to live" }}
      </SpButton>
      <span class="following">{{ s.live.value ? "Following live" : `Held at ${clock(s.cursor.value ?? to)}` }}</span>
      <span class="spacer" />
      <template v-if="canRecord">
        <SpButton :disabled="busy" @click="freeze">Freeze the last 5 min</SpButton>
        <SpButton v-if="!rec" variant="outline" tone="warning" :disabled="busy" @click="record"><span class="rec" />Record, up to 10 min</SpButton>
        <SpButton v-else variant="solid" tone="warning" :disabled="busy" @click="stop"><SpIcon name="stop" :size="12" />Stop recording</SpButton>
      </template>
      <SpButton v-if="fake" variant="outline" tone="warning" @click="s.triggerFake('fake error from the page')">Raise a fake error</SpButton>
    </div>

    <SpNotice v-if="saved" class="notice" dismissible @dismiss="saved = null">
      {{ savedInfo }}
      <template #action><SpButton variant="link" @click="s.openSession(saved.id)">Open it</SpButton></template>
    </SpNotice>

    <p class="help">
      <template v-if="canRecord">
        Sockpit always keeps the last 5 minutes. <strong>Freeze</strong> saves them as a recording. <strong>Record</strong> starts a new
        one that stops after 10 minutes, or when you press Stop.
        <template v-if="fake"><strong>Raise a fake error</strong> records the 30 seconds before it and the 30 after, as a real crash would.</template>
      </template>
      <template v-else>Fake data, generated in the page: nothing is recorded.</template>
      Space hold · R record · / filter
    </p>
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
.ticks {
  position: relative;
  height: 20px;
  margin-top: var(--space-4);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.ticks span {
  position: absolute;
  white-space: nowrap;
}
.ticks span:not(.now) {
  transform: translateX(-50%);
}
.ticks span:first-child {
  transform: none;
}
.ticks .now {
  right: 0;
  color: var(--color-text-secondary);
}
.loading {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-5);
  margin-top: var(--space-6);
  padding-top: var(--space-6);
  border-top: 1px solid var(--color-border);
}
.following {
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
.spacer {
  flex: 1;
}
.rec {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--color-recording);
}
.notice {
  margin-top: var(--space-5);
}
.help {
  margin-top: var(--space-5);
  font-size: var(--text-sm);
  line-height: var(--leading-relaxed);
  color: var(--color-text-muted);
}
.help strong {
  color: var(--color-text-secondary);
}
</style>
