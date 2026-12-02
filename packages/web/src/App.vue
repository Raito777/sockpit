<script setup lang="ts">
/**
 * Sockpit page: the timeline drives the console, the map and the detail panel.
 * Live: the cursor follows the end; a click on the timeline or on a message pauses.
 * Source: the collector if it answers (page served by it, or `npm run dev` with the collector
 * running); otherwise the fake game. `?fake` forces the fake game.
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import TimelineChart from "./components/TimelineChart.vue";
import EventConsole from "./components/EventConsole.vue";
import EventDetail from "./components/EventDetail.vue";
import NetworkMap from "./components/NetworkMap.vue";
import SessionBar from "./components/SessionBar.vue";
import LoginForm from "./components/LoginForm.vue";
import { useSockpit } from "./composables/useSockpit.js";
import { LARGE, LOBBY, SMALL } from "./data/generator.js";
import { KINDS, KIND_LABELS, clock } from "./data/describe.js";

const s = useSockpit();
const which = ref<"small" | "large" | "lobby">("small");
const SCENARIOS = { small: SMALL, large: LARGE, lobby: LOBBY };
const start = () => s.startFake(SCENARIOS[which.value]);

const liveUrl = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live`;
/** Does the collector require a password? ("Log out" button) */
const authRequired = ref(false);

const onVisibility = () => s.setHidden(document.visibilityState === "hidden");

onMounted(async () => {
  document.addEventListener("visibilitychange", onVisibility);
  // Does the collector answer? (page served by it, or proxied by Vite in development)
  const auth = new URLSearchParams(location.search).has("fake") ? undefined : await s.authState();
  if (!auth) return start();
  authRequired.value = auth.required;
  if (auth.authenticated) s.connectLive(liveUrl());
  else s.source.value = "locked";
});
onBeforeUnmount(() => {
  document.removeEventListener("visibilitychange", onVisibility);
  s.stopFake();
  s.disconnectLive();
});

const sourceLabel = computed(() => ({
  fake: "fake data",
  live: "collector",
  offline: "collector unreachable…",
  idle: "live paused (hidden tab)",
  session: "recorded session",
  locked: "login required",
})[s.source.value]);

const SPEEDS = [0.25, 0.5, 1, 2, 4];
const hasCollector = computed(() => s.source.value !== "fake");

const series = computed(() => (void s.version.value, s.recording.value.series()));
const marks = computed(() => (void s.version.value, s.recording.value.triggerMarks()));
const counters = computed(() => (void s.version.value, s.recording.value.lastCounters));
const perSecond = computed(() => {
  const c = counters.value;
  if (!c) return 0;
  return Math.round(c.types.reduce((n, t) => n + t.n, 0) / Math.max(1, (c.to - c.from) / 1000));
});

/** Number formatted in English (decimal point, comma thousands separator). */
const num = (n: number, digits = 0) => n.toLocaleString("en-US", { maximumFractionDigits: digits });

function toggleKind(k: (typeof KINDS)[number]) {
  if (s.filter.kinds.has(k)) s.filter.kinds.delete(k);
  else s.filter.kinds.add(k);
}
</script>

<template>
  <LoginForm v-if="s.source.value === 'locked'" :login="s.login" @done="s.connectLive(liveUrl())" />
  <div v-else class="page">
    <header>
      <h1>Sockpit</h1>
      <span class="tag" :class="s.source.value">{{ sourceLabel }}</span>
      <label v-if="s.source.value === 'fake'">Scenario
        <select v-model="which" @change="start">
          <option value="small">20 players, 4 groups</option>
          <option value="large">1,000 players, 100 groups</option>
          <option value="lobby">50 players, shared lobby + private rooms</option>
        </select>
      </label>
      <button v-if="s.live.value" @click="s.pause">⏸ Pause</button>
      <button v-else class="live" @click="s.goLive">● Back to live</button>
      <template v-if="!s.live.value">
        <button v-if="!s.playing.value" @click="s.play">▶ Play</button>
        <button v-else @click="s.stopPlay">⏸ Stop playback</button>
        <select v-model.number="s.speed.value" aria-label="Playback speed">
          <option v-for="v in SPEEDS" :key="v" :value="v">× {{ num(v, 2) }}</option>
        </select>
      </template>
      <button v-if="s.source.value !== 'session'" @click="s.trigger()">Trigger a recording</button>
      <span v-if="s.skipped.value" class="stats warn">{{ num(s.skipped.value) }} batches not received (page too slow)</span>
      <span class="stats" v-if="counters">
        {{ num(counters.players) }} players · {{ num(counters.groups) }} groups · {{ num(perSecond) }} messages/s
        <template v-if="counters.load"> · agent {{ num(counters.load.cpu, 2) }}%<template v-if="counters.load.shed"> (cut: {{ counters.load.shed.join(", ") }})</template></template>
      </span>
      <button v-if="authRequired" @click="s.logout()">Log out</button>
      <span class="where">{{ s.live.value ? "live" : `${s.playing.value ? `playing × ${num(s.speed.value, 2)}` : "paused"} at ${clock(s.cursor.value ?? 0)}` }}</span>
    </header>

    <SessionBar
      v-if="hasCollector"
      :sessions="s.sessions.value"
      :current="s.currentSession.value"
      :recording="s.recordingSession.value"
      :storage="s.storage.value"
      @freeze="s.freeze()"
      @record="s.startRecording()"
      @stop="s.stopRecording()"
      @open="s.openSession"
      @remove="s.deleteSession"
    />

    <TimelineChart :data="series" :marks="marks" :cursor="s.cursor.value" :live="s.live.value" @seek="s.seek" />

    <div class="filters">
      <span class="kinds">
        <label v-for="k in KINDS" :key="k">
          <input type="checkbox" :checked="s.filter.kinds.has(k)" @change="toggleKind(k)" /> {{ KIND_LABELS[k] }}
        </label>
      </span>
      <input v-model="s.filter.client" placeholder="client (id or name)" aria-label="Filter by client" />
      <input v-model="s.filter.group" placeholder="group" aria-label="Filter by group" />
      <input v-model="s.filter.name" placeholder="event name" aria-label="Filter by name" />
      <span class="count">{{ num(s.filtered.value.length) }} messages</span>
    </div>

    <main>
      <EventConsole
        :events="s.filtered.value"
        :version="s.version.value"
        :active-index="s.cursorIndex.value"
        :selected="s.selected.value"
        :live="s.live.value"
        @select="s.select"
      />
      <div class="side">
        <NetworkMap
          :recording="s.recording.value"
          :version="s.version.value"
          :cursor="s.cursor.value"
          :selected="s.selected.value"
          :live="s.live.value"
          :playing="s.playing.value"
          :speed="s.speed.value"
          @select-client="(sid) => (s.filter.client = sid)"
          @select-group="(g) => (s.filter.group = g)"
        />
        <EventDetail :event="s.selected.value" :recording="s.recording.value" :version="s.version.value" @select="s.select" />
      </div>
    </main>
  </div>
</template>

<style scoped>
.page { display: flex; flex-direction: column; height: 100%; padding: 10px 16px; box-sizing: border-box; gap: 8px; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
h1 { font-size: 18px; margin: 0; }
.tag { font-size: 12px; padding: 2px 6px; border-radius: 4px; background: var(--panel); border: 1px solid var(--line); color: var(--muted); }
.stats, .where { font-size: 13px; color: var(--muted); }
.tag.live { color: #2f9e44; border-color: #2f9e44; }
.tag.offline, .warn { color: #e03131; }
.where { margin-left: auto; }
button { padding: 4px 10px; border: 1px solid var(--line); background: var(--panel); border-radius: 4px; cursor: pointer; }
button.live { color: #2f9e44; }
.filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 13px; }
.filters input:not([type]) , .filters input[placeholder] { padding: 3px 6px; border: 1px solid var(--line); border-radius: 4px; background: var(--bg); width: 11em; }
.kinds { display: flex; flex-wrap: wrap; gap: 8px; }
.count { color: var(--muted); }
main { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) 380px; gap: 8px; }
.side { display: grid; grid-template-rows: 300px minmax(0, 1fr); gap: 8px; min-height: 0; }
@media (max-width: 900px) { main { grid-template-columns: 1fr; grid-template-rows: 1fr auto; } }
</style>
