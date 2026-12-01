/**
 * Page state: recording, live or paused, timeline cursor, filters, selection.
 * A single source of truth: the timeline drives the cursor, the console and the detail follow it.
 *
 * Two sources: the collector (WebSocket `/live`, when the page is served by it or Vite
 * proxies it) or the fake game (generator) otherwise.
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
  /** incremented with each batch: views read the recording again */
  const version = ref(0);
  /** live, the cursor follows the last event; paused, it stays where it was put */
  const live = ref(true);
  /** cursor time (ms); null = end of the recording */
  const cursor = ref<number | null>(null);
  const selected = shallowRef<ObsEvent | null>(null);
  const filter = reactive(emptyFilter(KINDS));
  /** events that pass the filter, kept up to date batch by batch */
  const filtered = shallowRef<ObsEvent[]>(markRaw([]));
  /** time of the last batch received from each agent: on reconnect, history already seen is ignored */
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

  /** Index, in the filtered list, of the event at the cursor (the last one when live). */
  const cursorIndex = computed(() => {
    void version.value;
    const list = filtered.value;
    if (live.value || cursor.value === null) return list.length - 1;
    const i = Math.min(list.length - 1, Math.max(0, indexAt(list, cursor.value)));
    // Selected message: that one, not the first of the same millisecond.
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

  /* ----- Collector ----- */

  /**
   * "fake": fake game; "live": collector; "offline": collector lost, reconnecting;
   * "idle": tab hidden for a long time, live feed detached (the module goes back to idle);
   * "session": replay of a recorded session.
   */
  const source = ref<"fake" | "live" | "offline" | "idle" | "session" | "locked">("fake");
  /** sessions recorded by the collector, and the one being replayed */
  const sessions = shallowRef<SessionInfo[]>([]);
  const currentSession = shallowRef<SessionInfo | null>(null);
  /** size of the sessions file */
  const storage = shallowRef<StorageInfo | null>(null);
  /** manual recording in progress ("Record" button) */
  const recordingSession = computed(() => sessions.value.find((x) => x.kind === "manual" && x.endedAt === null) ?? null);
  /** batches the collector could not send to this page (page too slow) */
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
   * Connects to the collector (`ws://host/live`); reconnects on its own if it restarts.
   * `keep`: keep what is already shown (reconnect) and only add new batches.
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
        // Session expired (or collector restarted: sessions are kept in memory):
        // the login screen rather than endless retries.
        const a = await authState();
        if (ws !== socket) return;
        if (a && !a.authenticated) source.value = "locked";
        else connectLive(liveUrl, true);
      }, 2_000);
    };
  }

  /* ----- Login (password-protected collector) ----- */

  /** Login state; undefined if the collector doesn't answer. */
  async function authState(): Promise<{ required: boolean; authenticated: boolean } | undefined> {
    try {
      const res = await fetch("/api/auth", { signal: AbortSignal.timeout(1_500) });
      if (!res.ok || !(res.headers.get("content-type") ?? "").includes("json")) return undefined;
      return (await res.json()) as { required: boolean; authenticated: boolean };
    } catch {
      return undefined;
    }
  }

  /** Session lost or expired: disconnect and the page shows the login screen. */
  function lock() {
    stopPlay();
    disconnectLive();
    source.value = "locked";
  }

  /** Returns an error message, or null if the login succeeded. */
  async function login(password: string): Promise<string | null> {
    try {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (res.ok) return null;
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return body.error ?? `refused (${res.status})`;
    } catch {
      return "collector unreachable";
    }
  }

  async function logout() {
    await fetch("/api/logout", { method: "POST" }).catch(() => undefined);
    currentSession.value = null;
    lock();
  }

  /* ----- Hidden tab ----- */

  // As long as a page is connected, the module sends detail (costly). A tab forgotten in the
  // background puts the module back to idle after `idleAfterMs`, and reconnects when it comes back.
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

  /* ----- Recorded sessions ----- */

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

  /** Freezes the collector's black box (the last minutes) into a session. */
  const freeze = (name = "") => api<SessionInfo>("POST", `/api/sessions/freeze?name=${encodeURIComponent(name)}`).then(refreshSessions);
  const startRecording = (name = "") => api<SessionInfo>("POST", `/api/sessions/record?name=${encodeURIComponent(name)}`).then(refreshSessions);
  async function stopRecording() {
    const r = recordingSession.value;
    if (r) await api("POST", `/api/sessions/${r.id}/stop`);
    await refreshSessions();
  }

  /** Replays a session: the live feed is detached, the timeline covers the whole session. */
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

  /** Leaves session replay and goes back to the collector's live feed. */
  function backToLive() {
    currentSession.value = null;
    stopPlay();
    if (liveUrl) connectLive(liveUrl);
  }

  /* ----- Playback (slow motion or fast forward) ----- */

  const playing = ref(false);
  /** playback speed: 1 = real time */
  const speed = ref(1);
  let player: ReturnType<typeof setInterval> | undefined;
  const PLAY_TICK_MS = 50;

  /** Plays from the cursor; stops at the end (live: rejoins the live feed). */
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

  /** "Trigger" button: the collector passes it on to the module, the fake game simulates it. */
  async function trigger(reason = "page button") {
    if (source.value === "fake") return triggerFake(reason);
    await fetch(`/api/trigger?reason=${encodeURIComponent(reason)}`, { method: "POST" }).catch(() => undefined);
  }

  /* ----- Fake game ----- */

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

  function triggerFake(reason = "page button") {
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
