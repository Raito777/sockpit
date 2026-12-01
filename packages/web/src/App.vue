<script setup lang="ts">
/**
 * Page de Sockpit : la frise pilote la console, la carte et le détail.
 * Direct : le curseur suit la fin ; un clic sur la frise ou sur un message met en pause.
 * Source : le collecteur s'il répond (page servie par lui, ou `npm run dev` avec le collecteur
 * lancé) ; sinon le faux jeu. `?fake` force le faux jeu.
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
/** Le collecteur demande-t-il un mot de passe ? (bouton « Se déconnecter ») */
const authRequired = ref(false);

const onVisibility = () => s.setHidden(document.visibilityState === "hidden");

onMounted(async () => {
  document.addEventListener("visibilitychange", onVisibility);
  // Le collecteur répond-il ? (page servie par lui, ou relayée par Vite en développement)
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
  fake: "fausses données",
  live: "collecteur",
  offline: "collecteur injoignable…",
  idle: "direct en pause (onglet caché)",
  session: "session enregistrée",
  locked: "connexion requise",
})[s.source.value]);

const SPEEDS = [0.25, 0.5, 1, 2, 4];
const hasCollector = computed(() => s.source.value !== "fake");

const series = computed(() => (void s.version.value, s.recording.value.series()));
const counters = computed(() => (void s.version.value, s.recording.value.lastCounters));
const perSecond = computed(() => {
  const c = counters.value;
  if (!c) return 0;
  return Math.round(c.types.reduce((n, t) => n + t.n, 0) / Math.max(1, (c.to - c.from) / 1000));
});

/** Nombre à la française (virgule décimale, espace des milliers). */
const fr = (n: number, digits = 0) => n.toLocaleString("fr-FR", { maximumFractionDigits: digits });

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
      <label v-if="s.source.value === 'fake'">Scénario
        <select v-model="which" @change="start">
          <option value="small">20 joueurs, 4 groupes</option>
          <option value="large">1 000 joueurs, 100 groupes</option>
          <option value="lobby">50 joueurs, salon commun + rooms privées</option>
        </select>
      </label>
      <button v-if="s.live.value" @click="s.pause">⏸ Pause</button>
      <button v-else class="live" @click="s.goLive">● Revenir au direct</button>
      <template v-if="!s.live.value">
        <button v-if="!s.playing.value" @click="s.play">▶ Lire</button>
        <button v-else @click="s.stopPlay">⏸ Arrêter la lecture</button>
        <select v-model.number="s.speed.value" aria-label="Vitesse de lecture">
          <option v-for="v in SPEEDS" :key="v" :value="v">× {{ fr(v, 2) }}</option>
        </select>
      </template>
      <button v-if="s.source.value !== 'session'" @click="s.trigger()">Déclencher un enregistrement</button>
      <span v-if="s.skipped.value" class="stats warn">{{ fr(s.skipped.value) }} lots non reçus (page trop lente)</span>
      <span class="stats" v-if="counters">
        {{ fr(counters.players) }} joueurs · {{ fr(counters.groups) }} groupes · {{ fr(perSecond) }} messages/s
        <template v-if="counters.load"> · module {{ fr(counters.load.cpu, 2) }} %<template v-if="counters.load.shed"> (coupé : {{ counters.load.shed.join(", ") }})</template></template>
      </span>
      <button v-if="authRequired" @click="s.logout()">Se déconnecter</button>
      <span class="where">{{ s.live.value ? "direct" : `${s.playing.value ? `lecture × ${fr(s.speed.value, 2)}` : "pause"} à ${clock(s.cursor.value ?? 0)}` }}</span>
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

    <TimelineChart :data="series" :cursor="s.cursor.value" :live="s.live.value" @seek="s.seek" />

    <div class="filters">
      <span class="kinds">
        <label v-for="k in KINDS" :key="k">
          <input type="checkbox" :checked="s.filter.kinds.has(k)" @change="toggleKind(k)" /> {{ KIND_LABELS[k] }}
        </label>
      </span>
      <input v-model="s.filter.client" placeholder="client (id ou nom)" aria-label="Filtrer par client" />
      <input v-model="s.filter.group" placeholder="groupe" aria-label="Filtrer par groupe" />
      <input v-model="s.filter.name" placeholder="nom d'événement" aria-label="Filtrer par nom" />
      <span class="count">{{ fr(s.filtered.value.length) }} messages</span>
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
