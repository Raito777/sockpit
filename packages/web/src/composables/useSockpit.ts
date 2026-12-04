/**
 * Page state, put together from focused composables:
 *   useRecording   the events shown (live feed, fake game or replayed session)
 *   useFilters     kind chips, search, filtered events, counts
 *   usePlayback    following live, held, playing; the cursor
 *   useSelection   the selected message and the one at the cursor
 *   useSessions    recordings kept by the collector
 *   useConnection  collector, login, reconnection, fake game
 * and the screen to show (`screen`). The App provides it to the tree (`provideSockpit`);
 * components get it with `useSockpitContext()` instead of props passed through every level.
 */

import { computed, inject, provide, ref, type InjectionKey } from "vue";
import type { Batch } from "@sockpit/protocol";
import { useConnection } from "./useConnection.js";
import { useFilters } from "./useFilters.js";
import { usePlayback } from "./usePlayback.js";
import { useRecording } from "./useRecording.js";
import { useSelection } from "./useSelection.js";
import { useSessions, type Transport } from "./useSessions.js";
import { useNow } from "../ui/composables/useNow.js";

/** An agent that sent nothing for this long is considered gone. */
export const AGENT_GONE_MS = 5_000;
/** Connecting for longer than this: the page says what to check. */
export const CONNECT_PATIENCE_MS = 10_000;
/** A short outage keeps the current screen; past this, the "unreachable" screen. */
export const OUTAGE_GRACE_MS = 3_000;

/**
 * connecting: first connection to the collector; unreachable: collector lost;
 * locked: sign-in required; refused: the collector only answers locally; waiting: no game server and no recording yet;
 * disconnected: no game server, recordings to look at; live: live traffic (or fake game);
 * replay: a recording.
 */
export type Screen = "connecting" | "unreachable" | "locked" | "refused" | "waiting" | "disconnected" | "live" | "replay";

export interface SockpitOptions {
  maxEvents?: number;
  /** collector API (default: HTTP on this origin) */
  transport?: Transport;
  /** every batch of the fake game (the online demo records them) */
  onFakeBatch?: (b: Batch) => void;
}

export function useSockpit(options: SockpitOptions = {}) {
  const store = useRecording(options.maxEvents);
  const filters = useFilters(store);
  const connection = useConnection({
    ingest: (b) => store.ingest(b),
    reset: () => store.reset(),
    setSessions: (list, st) => sessions.setList(list, st),
    onFakeBatch: options.onFakeBatch,
  });
  const playback = usePlayback(store, { isReplay: () => connection.source.value === "session" });
  const selection = useSelection(store, filters, playback);
  const sessions = useSessions({
    transport: options.transport,
    onUnauthorized: () => {
      playback.stopPlay();
      sessions.current.value = null;
      connection.lock();
    },
  });
  const startedAt = Date.now();
  const now = useNow();

  /** Feeds a batch as if it came from the live feed (tests, tools). */
  const ingest = (b: Batch) => connection.ingest(b);

  /** Replays a session: the live feed is detached, the timeline covers the whole session. */
  async function openSession(id: number) {
    const data = await sessions.load(id);
    if (!data) return;
    connection.enterReplay();
    playback.stopPlay();
    store.reset();
    sessions.current.value = data.session;
    for (const b of data.batches) store.ingest(b);
    const events = store.recording.value.events;
    playback.seek(events.length ? events[0].t : data.session.startedAt);
  }

  /** Leaves the replay and goes back to the collector's live feed. */
  function backToLive() {
    sessions.current.value = null;
    playback.stopPlay();
    connection.resume();
  }

  /** "Live" button: rejoin the live feed (from a replay) or follow live again (from a held view). */
  function goLive() {
    if (connection.source.value === "session") return backToLive();
    playback.follow();
  }

  /**
   * Live "5 min" view: fetches the collector's black box (its last minutes) and adds what the page
   * doesn't have yet, older than its first event (decision Q29: on demand, never on opening).
   */
  const blackBoxLoaded = ref(false);
  async function loadBlackBox(): Promise<boolean> {
    if (blackBoxLoaded.value || connection.source.value !== "live") return blackBoxLoaded.value;
    const data = await sessions.api<{ batches: Batch[] }>("GET", "/api/blackbox");
    if (!data) return false;
    const firstT = store.recording.value.events[0]?.t ?? Infinity;
    for (const b of data.batches) {
      const older = b.events.filter((e) => e.t < firstT);
      if (older.length) store.ingest({ ...b, events: older, counters: undefined, snapshot: undefined });
    }
    blackBoxLoaded.value = true;
    return true;
  }
  store.onReset(() => (blackBoxLoaded.value = false));

  async function deleteSession(id: number) {
    await sessions.remove(id);
    if (sessions.current.value?.id === id) backToLive();
  }

  async function logout() {
    playback.stopPlay();
    sessions.current.value = null;
    await connection.logout();
  }

  /** Agents that sent something recently. */
  const liveAgents = computed(() => connection.agents.value.filter((a) => now.value - a.lastSeen < AGENT_GONE_MS));

  const screen = computed<Screen>(() => {
    const src = connection.source.value;
    if (src === "locked") return "locked";
    if (src === "refused") return "refused";
    if (src === "session") return "replay";
    if (src === "fake" || src === "idle") return "live";
    if (src === "offline") {
      if (!connection.everConnected.value) return now.value - startedAt < CONNECT_PATIENCE_MS ? "connecting" : "unreachable";
      const since = connection.offlineSince.value ?? now.value;
      return now.value - since < OUTAGE_GRACE_MS ? "live" : "unreachable";
    }
    if (liveAgents.value.length) return "live";
    return sessions.sessions.value.length ? "disconnected" : "waiting";
  });

  return {
    // state, by concern
    store, filters, playback, selection, connection, screen, liveAgents, loadBlackBox, blackBoxLoaded,
    /** recordings kept by the collector (useSessions) */
    library: sessions,
    // flat API (kept for tests and tools)
    recording: store.recording,
    version: store.version,
    live: playback.live,
    cursor: playback.cursor,
    playing: playback.playing,
    speed: playback.speed,
    cursorIndex: selection.cursorIndex,
    selected: selection.selected,
    filter: filters.filter,
    filtered: filters.filtered,
    source: connection.source,
    skipped: connection.skipped,
    scenario: connection.scenario,
    currentSession: sessions.current,
    recordingSession: sessions.recordingSession,
    storage: sessions.storage,
    authState: connection.authState,
    login: connection.login,
    logout,
    ingest,
    seek: playback.seek,
    select: selection.select,
    goLive,
    pause: playback.hold,
    play: playback.play,
    stopPlay: playback.stopPlay,
    startFake: connection.startFake,
    stopFake: connection.stopFake,
    triggerFake: connection.triggerFake,
    trigger: connection.trigger,
    connectLive: connection.connectLive,
    disconnectLive: connection.disconnectLive,
    setHidden: connection.setHidden,
    refreshSessions: sessions.refresh,
    freeze: sessions.freeze,
    startRecording: sessions.startRecording,
    stopRecording: sessions.stopRecording,
    openSession,
    deleteSession,
    backToLive,
    sessions: sessions.sessions,
  };
}

export type Sockpit = ReturnType<typeof useSockpit>;

const SOCKPIT: InjectionKey<Sockpit> = Symbol("sockpit");

/** Gives the page state to every component below. */
export function provideSockpit(s: Sockpit): Sockpit {
  provide(SOCKPIT, s);
  return s;
}

/** Page state given by the App. */
export function useSockpitContext(): Sockpit {
  const s = inject(SOCKPIT);
  if (!s) throw new Error("useSockpitContext() outside the Sockpit page (provideSockpit missing)");
  return s;
}
