/**
 * État de la page : enregistrement, direct ou pause, curseur de la frise, filtres, sélection.
 * Une seule source de vérité : la frise pilote le curseur, la console et le détail le suivent.
 *
 * Deux sources : le collecteur (WebSocket `/live`, quand la page est servie par lui ou que Vite
 * le relaie) ou le faux jeu (générateur), sinon.
 */

import { computed, markRaw, reactive, ref, shallowRef, watch } from "vue";
import type { Batch, ObsEvent } from "@sockpit/protocol";
import { FakeGame, type Scenario } from "../data/generator.js";
import { Recording, indexAt } from "../data/recording.js";
import { emptyFilter, matches } from "../data/filter.js";
import { KINDS } from "../data/describe.js";
import type { LiveMessage, SessionInfo, StorageInfo } from "../data/live.js";

export function useSockpit(options: { maxEvents?: number } = {}) {
  const recording = shallowRef(markRaw(new Recording(options.maxEvents)));
  /** incrémenté à chaque lot : les vues relisent l'enregistrement */
  const version = ref(0);
  /** en direct, le curseur suit le dernier événement ; en pause, il reste où on l'a mis */
  const live = ref(true);
  /** heure du curseur (ms) ; null = fin de l'enregistrement */
  const cursor = ref<number | null>(null);
  const selected = shallowRef<ObsEvent | null>(null);
  const filter = reactive(emptyFilter(KINDS));
  /** événements qui passent le filtre, tenus à jour lot par lot */
  const filtered = shallowRef<ObsEvent[]>(markRaw([]));
  /** heure du dernier lot reçu de chaque agent : à la reconnexion, l'historique déjà vu est ignoré */
  const lastBatchT = new Map<string, number>();

  const refilter = () => {
    filtered.value = markRaw(recording.value.events.filter((e) => matches(e, filter)));
  };
  watch(() => [filter.client, filter.group, filter.name, [...filter.kinds].join()], refilter);

  function ingest(batch: Batch) {
    lastBatchT.set(batch.agent.id, Math.max(batch.t, lastBatchT.get(batch.agent.id) ?? -Infinity));
    const before = recording.value.evicted;
    const added = recording.value.ingest(batch);
    if (recording.value.evicted !== before || (added.length && filtered.value.length && added[0].t < filtered.value[filtered.value.length - 1].t)) {
      refilter();
    } else {
      for (const e of added) if (matches(e, filter)) filtered.value.push(e);
    }
    version.value++;
  }

  /** Indice, dans la liste filtrée, de l'événement au curseur (dernier en direct). */
  const cursorIndex = computed(() => {
    void version.value;
    const list = filtered.value;
    if (live.value || cursor.value === null) return list.length - 1;
    const i = Math.min(list.length - 1, Math.max(0, indexAt(list, cursor.value)));
    // Message sélectionné : c'est lui, pas le premier de la même milliseconde.
    const sel = selected.value;
    if (sel && sel.t === cursor.value) for (let j = i; j < list.length && list[j].t === sel.t; j++) if (list[j] === sel) return j;
    return i;
  });

  function seek(t: number) {
    live.value = false;
    cursor.value = t;
  }

  function select(e: ObsEvent | null) {
    selected.value = e;
    if (e) seek(e.t);
  }

  function goLive() {
    if (source.value === "session") return backToLive();
    stopPlay();
    live.value = true;
    cursor.value = null;
  }

  function pause() {
    if (!live.value) return;
    const events = recording.value.events;
    seek(events.length ? events[events.length - 1].t : Date.now());
  }

  /* ----- Collecteur ----- */

  /**
   * "fake" : faux jeu ; "live" : collecteur ; "offline" : collecteur perdu, reconnexion en cours ;
   * "idle" : onglet caché depuis longtemps, direct débranché (le module revient en veille) ;
   * "session" : relecture d'une session enregistrée.
   */
  const source = ref<"fake" | "live" | "offline" | "idle" | "session" | "locked">("fake");
  /** sessions enregistrées par le collecteur, et celle qu'on relit */
  const sessions = shallowRef<SessionInfo[]>([]);
  const currentSession = shallowRef<SessionInfo | null>(null);
  /** taille du fichier des sessions */
  const storage = shallowRef<StorageInfo | null>(null);
  /** enregistrement manuel en cours (bouton « Enregistrer ») */
  const recordingSession = computed(() => sessions.value.find((x) => x.kind === "manual" && x.endedAt === null) ?? null);
  /** lots que le collecteur n'a pas pu envoyer à cette page (page trop lente) */
  const skipped = ref(0);
  let ws: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let liveUrl = "";

  function reset() {
    recording.value = markRaw(new Recording(options.maxEvents));
    filtered.value = markRaw([]);
    selected.value = null;
    goLive();
  }

  /**
   * Se branche sur le collecteur (`ws://hôte/live`) ; se reconnecte seul s'il redémarre.
   * `keep` : garder ce qui est déjà affiché (reconnexion) et n'ajouter que les lots nouveaux.
   */
  function connectLive(url: string, keep = false) {
    stopFake();
    disconnectLive();
    liveUrl = url;
    if (!keep) {
      reset();
      lastBatchT.clear();
    }
    source.value = "offline";
    const socket = (ws = new WebSocket(url));
    socket.onopen = () => { source.value = "live"; };
    socket.onmessage = (m) => {
      let msg: LiveMessage;
      try {
        msg = JSON.parse(String(m.data)) as LiveMessage;
      } catch {
        return;
      }
      if (msg.type === "hello") {
        sessions.value = msg.sessions ?? [];
        if (msg.storage) storage.value = msg.storage;
        for (const b of msg.history) if (b.t > (lastBatchT.get(b.agent.id) ?? -Infinity)) ingest(b);
      } else if (msg.type === "sessions") {
        sessions.value = msg.sessions;
        if (msg.storage) storage.value = msg.storage;
      } else if (msg.type === "batches") {
        for (const b of msg.batches) ingest(b);
      } else if (msg.type === "lag") {
        skipped.value += msg.skipped;
      }
    };
    socket.onclose = () => {
      if (ws !== socket) return;
      source.value = "offline";
      retry = setTimeout(async () => {
        retry = undefined;
        // Connexion expirée (ou collecteur relancé : les connexions sont gardées en mémoire) :
        // l'écran de connexion plutôt que des essais sans fin.
        const a = await authState();
        if (ws !== socket) return;
        if (a && !a.authenticated) source.value = "locked";
        else connectLive(liveUrl, true);
      }, 2_000);
    };
  }

  /* ----- Connexion (collecteur protégé par mot de passe) ----- */

  /** État de la connexion ; undefined si le collecteur ne répond pas. */
  async function authState(): Promise<{ required: boolean; authenticated: boolean } | undefined> {
    try {
      const res = await fetch("/api/auth", { signal: AbortSignal.timeout(1_500) });
      if (!res.ok || !(res.headers.get("content-type") ?? "").includes("json")) return undefined;
      return (await res.json()) as { required: boolean; authenticated: boolean };
    } catch {
      return undefined;
    }
  }

  /** Connexion perdue ou expirée : on se débranche et la page affiche l'écran de connexion. */
  function lock() {
    stopPlay();
    disconnectLive();
    source.value = "locked";
  }

  /** Rend un message d'erreur, ou null si la connexion a réussi. */
  async function login(password: string): Promise<string | null> {
    try {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (res.ok) return null;
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return body.error ?? `refusé (${res.status})`;
    } catch {
      return "collecteur injoignable";
    }
  }

  async function logout() {
    await fetch("/api/logout", { method: "POST" }).catch(() => undefined);
    currentSession.value = null;
    lock();
  }

  /* ----- Onglet caché ----- */

  // Tant qu'une page est branchée, le module envoie le détail (coûteux). Un onglet oublié en
  // arrière-plan rend la veille au module au bout de `idleAfterMs`, et se rebranche au retour.
  let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  function setHidden(hidden: boolean, idleAfterMs = 120_000) {
    if (hiddenTimer) clearTimeout(hiddenTimer);
    hiddenTimer = undefined;
    if (hidden && (source.value === "live" || source.value === "offline")) {
      hiddenTimer = setTimeout(() => {
        disconnectLive();
        source.value = "idle";
      }, idleAfterMs);
    } else if (!hidden && source.value === "idle") {
      connectLive(liveUrl, true);
    }
  }

  function disconnectLive() {
    if (retry) clearTimeout(retry);
    retry = undefined;
    const socket = ws;
    ws = undefined;
    socket?.close();
  }

  /* ----- Sessions enregistrées ----- */

  async function api<T>(method: string, path: string): Promise<T | undefined> {
    try {
      const res = await fetch(path, { method });
      if (res.status === 401) lock();
      return res.ok ? ((await res.json()) as T) : undefined;
    } catch {
      return undefined;
    }
  }

  async function refreshSessions() {
    const [list, st] = await Promise.all([api<SessionInfo[]>("GET", "/api/sessions"), api<StorageInfo>("GET", "/api/storage")]);
    if (list) sessions.value = list;
    if (st) storage.value = st;
  }

  /** Fige la boîte noire du collecteur (les dernières minutes) en session. */
  const freeze = (name = "") => api<SessionInfo>("POST", `/api/sessions/freeze?name=${encodeURIComponent(name)}`).then(refreshSessions);
  const startRecording = (name = "") => api<SessionInfo>("POST", `/api/sessions/record?name=${encodeURIComponent(name)}`).then(refreshSessions);
  async function stopRecording() {
    const r = recordingSession.value;
    if (r) await api("POST", `/api/sessions/${r.id}/stop`);
    await refreshSessions();
  }

  /** Relit une session : le direct est débranché, la frise couvre toute la session. */
  async function openSession(id: number) {
    const data = await api<{ session: SessionInfo; batches: Batch[] }>("GET", `/api/sessions/${id}`);
    if (!data) return;
    stopFake();
    disconnectLive();
    stopPlay();
    reset();
    lastBatchT.clear();
    source.value = "session";
    currentSession.value = data.session;
    for (const b of data.batches) ingest(b);
    const events = recording.value.events;
    seek(events.length ? events[0].t : data.session.startedAt);
  }

  async function deleteSession(id: number) {
    await api("DELETE", `/api/sessions/${id}`);
    if (currentSession.value?.id === id) backToLive();
    await refreshSessions();
  }

  /** Quitte la relecture d'une session et revient au direct du collecteur. */
  function backToLive() {
    currentSession.value = null;
    stopPlay();
    if (liveUrl) connectLive(liveUrl);
  }

  /* ----- Lecture (relecture au ralenti ou en accéléré) ----- */

  const playing = ref(false);
  /** vitesse de lecture : 1 = temps réel */
  const speed = ref(1);
  let player: ReturnType<typeof setInterval> | undefined;
  const PLAY_TICK_MS = 50;

  /** Lit à partir du curseur ; s'arrête à la fin (en direct : rejoint le direct). */
  function play() {
    const events = recording.value.events;
    if (!events.length) return;
    if (live.value || cursor.value === null || cursor.value >= events[events.length - 1].t) seek(events[0].t);
    stopPlay();
    playing.value = true;
    player = setInterval(() => {
      const list = recording.value.events;
      const end = list.length ? list[list.length - 1].t : 0;
      const next = (cursor.value ?? end) + PLAY_TICK_MS * speed.value;
      if (next >= end) {
        stopPlay();
        if (source.value === "session") cursor.value = end;
        else goLive();
        return;
      }
      cursor.value = next;
    }, PLAY_TICK_MS);
  }

  function stopPlay() {
    if (player) clearInterval(player);
    player = undefined;
    playing.value = false;
  }

  /** Bouton « déclencher » : le collecteur le transmet au module, le faux jeu le simule. */
  async function trigger(reason = "bouton de la page") {
    if (source.value === "fake") return triggerFake(reason);
    await fetch(`/api/trigger?reason=${encodeURIComponent(reason)}`, { method: "POST" }).catch(() => undefined);
  }

  /* ----- Faux jeu ----- */

  let game: FakeGame | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const scenario = shallowRef<Scenario | null>(null);

  function startFake(next: Scenario, tickMs = 100) {
    stopFake();
    disconnectLive();
    source.value = "fake";
    reset();
    scenario.value = next;
    game = new FakeGame(next);
    const g = game;
    timer = setInterval(() => ingest(g.next(Date.now())), tickMs);
  }

  function stopFake() {
    if (timer) clearInterval(timer);
    timer = undefined;
    game = undefined;
  }

  function triggerFake(reason = "bouton de la page") {
    game?.trigger(reason);
  }

  return {
    recording, version, live, cursor, cursorIndex, selected, filter, filtered, scenario, source, skipped,
    authState, login, logout,
    sessions, currentSession, recordingSession, storage, playing, speed,
    ingest, seek, select, goLive, pause, startFake, stopFake, triggerFake, connectLive, disconnectLive, trigger, setHidden,
    refreshSessions, freeze, startRecording, stopRecording, openSession, deleteSession, backToLive, play, stopPlay,
  };
}

export type Sockpit = ReturnType<typeof useSockpit>;
