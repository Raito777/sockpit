<script setup lang="ts">
/**
 * Header of the live view: where the traffic comes from and how much, and what the agent costs.
 * While a recording runs, its timer replaces the agent line.
 */
import { computed } from "vue";
import { useSockpitContext } from "../../composables/useSockpit.js";
import { LARGE, LOBBY, ROOMS, SMALL, type Scenario } from "../../data/generator.js";
import { SpStatus, useNow } from "../../ui/index.js";
import AppHeader from "../shell/AppHeader.vue";
import { clockDuration, num } from "../recordings/format.js";
import { cpuText, liveStats } from "./stats.js";

const s = useSockpitContext();
const now = useNow();

const stats = computed(() => liveStats(s.liveAgents.value));
const subtitle = computed(() => {
  const st = stats.value;
  const where = s.source.value === "fake" ? "Fake game in the page" : s.connection.liveAddress() || location.host;
  return [
    where,
    s.source.value === "fake" ? "" : `${st.agents} agent${st.agents === 1 ? "" : "s"}`,
    `${num(st.players)} players`,
    `${num(st.groups)} groups`,
    `${num(st.perSecond)} messages/s`,
  ]
    .filter(Boolean)
    .join(" · ");
});

const rec = computed(() => s.library.recordingSession.value);
const LIMIT_MS = 10 * 60_000;
const recText = computed(() => {
  const r = rec.value;
  if (!r) return "";
  const cpu = stats.value.cpu;
  return `Recording ${clockDuration(now.value - r.startedAt)} of ${clockDuration(LIMIT_MS)}${cpu !== undefined ? ` · ${cpuText(cpu)}` : ""}`;
});
const agentText = computed(() => {
  const st = stats.value;
  if (s.source.value === "idle") return "Live paused: tab hidden";
  const what = st.detail ? "Agent sending detail" : "Agent idle";
  const cost = st.cpu !== undefined ? ` · ${cpuText(st.cpu)}` : "";
  const shed = st.shed.length ? ` · cut: ${st.shed.join(", ")}` : "";
  return what + cost + shed;
});

/* Fake game: choice of scenario. */
const SCENARIOS: { id: string; label: string; scenario: Scenario }[] = [
  { id: "small", label: "20 players, 4 groups", scenario: SMALL },
  { id: "rooms", label: "200 players, 20 groups", scenario: ROOMS },
  { id: "large", label: "1,000 players, 100 groups", scenario: LARGE },
  { id: "lobby", label: "50 players, shared lobby + private rooms", scenario: LOBBY },
];
const scenarioId = computed({
  get: () => SCENARIOS.find((x) => x.scenario === s.scenario.value)?.id ?? "small",
  set: (id: string) => s.startFake(SCENARIOS.find((x) => x.id === id)!.scenario),
});
</script>

<template>
  <AppHeader>
    <h1 class="h1">Live traffic</h1>
    <p class="sub">{{ subtitle }}</p>
    <template #status>
      <label v-if="s.source.value === 'fake'" class="scenario">
        <span>Scenario</span>
        <select v-model="scenarioId">
          <option v-for="x in SCENARIOS" :key="x.id" :value="x.id">{{ x.label }}</option>
        </select>
      </label>
      <SpStatus v-if="rec" tone="recording" pulse announce>{{ recText }}</SpStatus>
      <SpStatus v-else :tone="s.source.value === 'idle' ? 'off' : 'live'">{{ agentText }}</SpStatus>
      <SpStatus v-if="s.skipped.value" tone="error">{{ num(s.skipped.value) }} batches not received (page too slow)</SpStatus>
    </template>
  </AppHeader>
</template>

<style scoped>
.h1 {
  font-size: var(--text-2xl);
  font-weight: var(--weight-semibold);
  line-height: var(--leading-tight);
}
.sub {
  margin-top: var(--space-1);
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
.scenario {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
select {
  height: var(--control-height);
  padding: 0 var(--space-4);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
  background: var(--color-surface);
}
</style>
