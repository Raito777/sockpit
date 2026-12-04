/**
 * Where the data comes from: the collector (WebSocket `/live`, page served by it or proxied by
 * Vite) or the fake game. Also the login (password-protected collector), the reconnection and
 * the hidden tab.
 */

import { getCurrentScope, onScopeDispose, ref, shallowRef } from "vue";
import type { Batch } from "@sockpit/protocol";
import { FakeGame, type Scenario } from "../data/generator.js";
import type { AgentSummary, LiveMessage, SessionInfo, StorageInfo } from "../data/live.js";

/**
 * "fake": fake game; "live": collector; "offline": collector lost (or not reached yet), reconnecting;
 * "idle": tab hidden for a long time, live feed detached (the module goes back to idle);
 * "session": replay of a recorded session; "locked": login required;
 * "refused": the collector only answers on its own machine (no password set).
 */
export type Source = "fake" | "live" | "offline" | "idle" | "session" | "locked" | "refused";

export interface AuthState {
  required: boolean;
  authenticated: boolean;
  /** the collector refuses this address: no password set, local access only */
  refused?: boolean;
}

/** Answer to a login attempt: null on success. */
export interface LoginError {
  message: string;
  /** tries left before a pause (when the collector says so) */
  triesLeft?: number;
  /** locked until (ms) */
  retryAt?: number;
}

export interface ConnectionHooks {
  ingest: (b: Batch) => void;
  reset: () => void;
  setSessions: (list: SessionInfo[], storage?: StorageInfo) => void;
  /** every batch of the fake game, even while a recording is replayed (the online demo records them) */
  onFakeBatch?: (b: Batch) => void;
}

/** Fake game: what the page shows again when coming back from a replay (like the collector's history). */
const FAKE_HISTORY_MS = 30_000;

const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 10_000;

export function useConnection(hooks: ConnectionHooks) {
  const source = ref<Source>("fake");
  /** batches the collector could not send to this page (page too slow) */
  const skipped = ref(0);
  /** agents known to the collector; `lastSeen`: when their last batch reached the collector, in this page's clock */
  const agents = shallowRef<AgentSummary[]>([]);
  /** size of the collector's black box (ms) */
  const blackBoxMs = ref(300_000);
  /** has the live channel been open at least once since the page loaded */
  const everConnected = ref(false);
  /** first failure of the current outage, last message received, next reconnection (ms) */
  const offlineSince = ref<number | null>(null);
  const lastContact = ref<number | null>(null);
  const retryAt = ref<number | null>(null);
  /** the collector requires a password ("Sign out" button) */
  const authRequired = ref(false);
  /** "Sign in" screen after a session expired (rather than a first visit) */
  const expired = ref(false);
  /** recordings the collector keeps before replacing the oldest (not kept) one */
  const maxSessions = ref(10);
  /** the collector's MCP server: open, needs a token */
  const mcp = ref<{ enabled: boolean; token: boolean } | null>(null);

  /** time of the last batch received from each agent: on reconnect, history already seen is ignored */
  const lastBatchT = new Map<string, number>();
  let ws: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let liveUrl = "";

  /** `fresh`: just sent by the agent (not history replayed on connection): it is alive. */
  function noteBatch(b: Batch, fresh: boolean) {
    lastBatchT.set(b.agent.id, Math.max(b.t, lastBatchT.get(b.agent.id) ?? -Infinity));
    const list = agents.value;
    const i = list.findIndex((a) => a.agent.id === b.agent.id);
    if (i < 0) {
      agents.value = [...list, { agent: b.agent, lastSeen: fresh ? Date.now() : 0, mode: b.mode, batches: 1, events: b.events.length, dropped: b.dropped, gaps: 0, lastCounters: b.counters }];
    } else {
      const a = list[i];
      const next = { ...a, lastSeen: fresh ? Date.now() : a.lastSeen, mode: b.mode, batches: a.batches + 1, events: a.events + b.events.length, lastCounters: b.counters ?? a.lastCounters };
      agents.value = list.map((x, j) => (j === i ? next : x));
    }
  }

  function ingest(b: Batch, fresh = true) {
    noteBatch(b, fresh);
    hooks.ingest(b);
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
      hooks.reset();
      lastBatchT.clear();
      agents.value = [];
    }
    source.value = "offline";
    const socket = (ws = new WebSocket(url));
    socket.onopen = () => {
      source.value = "live";
      everConnected.value = true;
      offlineSince.value = null;
      retryAt.value = null;
      attempts = 0;
      lastContact.value = Date.now();
    };
    socket.onmessage = (m) => {
      let msg: LiveMessage;
      try {
        msg = JSON.parse(String(m.data)) as LiveMessage;
      } catch {
        return;
      }
      lastContact.value = Date.now();
      if (msg.type === "hello") {
        hooks.setSessions(msg.sessions ?? [], msg.storage);
        // Collector clock → page clock: only the age of the last batch matters.
        const now = Date.now();
        if (msg.agents) agents.value = msg.agents.map((a) => ({ ...a, lastSeen: now - Math.max(0, msg.t - a.lastSeen) }));
        if (msg.blackBoxMs) blackBoxMs.value = msg.blackBoxMs;
        if (msg.maxSessions) maxSessions.value = msg.maxSessions;
        if (msg.mcp) mcp.value = msg.mcp;
        for (const b of msg.history) if (b.t > (lastBatchT.get(b.agent.id) ?? -Infinity)) ingest(b, false);
      } else if (msg.type === "sessions") {
        hooks.setSessions(msg.sessions, msg.storage);
      } else if (msg.type === "batches") {
        for (const b of msg.batches) ingest(b);
      } else if (msg.type === "lag") {
        skipped.value += msg.skipped;
      }
    };
    socket.onclose = () => {
      if (ws !== socket) return;
      source.value = "offline";
      offlineSince.value ??= Date.now();
      scheduleRetry();
    };
  }

  function scheduleRetry() {
    const delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(attempts, 3));
    attempts++;
    retryAt.value = Date.now() + delay;
    retry = setTimeout(() => void reconnect(), delay);
  }

  /** Tries the collector again now (instead of waiting for the next attempt). */
  async function reconnect() {
    if (retry) clearTimeout(retry);
    retry = undefined;
    const socket = ws;
    // Session expired (or collector restarted: sessions are kept in memory):
    // the login screen rather than endless retries.
    const a = await authState();
    if (ws !== socket) return;
    if (a?.refused) refuse();
    else if (a && !a.authenticated) {
      expired.value = true;
      lock();
    } else connectLive(liveUrl, true);
  }

  /* ----- Login (password-protected collector) ----- */

  /** Login state; undefined if the collector doesn't answer. */
  async function authState(): Promise<AuthState | undefined> {
    try {
      const res = await fetch("/api/auth", { signal: AbortSignal.timeout(1_500) });
      if (!(res.headers.get("content-type") ?? "").includes("json")) return undefined;
      if (res.status === 403) {
        const body = (await res.json().catch(() => ({}))) as { localOnly?: boolean };
        return body.localOnly ? { required: false, authenticated: false, refused: true } : undefined;
      }
      if (!res.ok) return undefined;
      const a = (await res.json()) as AuthState;
      authRequired.value = a.required;
      return a;
    } catch {
      return undefined;
    }
  }

  /** The collector refuses this address (no password, local access only). */
  function refuse() {
    disconnectLive();
    source.value = "refused";
  }

  /** Session lost or expired: disconnect, the page shows the sign-in screen. */
  function lock() {
    disconnectLive();
    source.value = "locked";
  }

  /** Returns an error message, or null if the login succeeded. */
  async function login(password: string): Promise<string | null> {
    return (await signIn(password))?.message ?? null;
  }

  /** Same as `login`, with the tries left and the end of a pause when the collector gives them. */
  async function signIn(password: string): Promise<LoginError | null> {
    try {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (res.ok) {
        expired.value = false;
        return null;
      }
      const body = (await res.json().catch(() => ({}))) as { error?: string; triesLeft?: number; retryAfterMs?: number };
      return {
        message: body.error ?? `refused (${res.status})`,
        triesLeft: body.triesLeft,
        retryAt: body.retryAfterMs !== undefined ? Date.now() + body.retryAfterMs : undefined,
      };
    } catch {
      return { message: "collector unreachable" };
    }
  }

  async function logout() {
    await fetch("/api/logout", { method: "POST" }).catch(() => undefined);
    expired.value = false;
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
    retryAt.value = null;
    const socket = ws;
    ws = undefined;
    socket?.close();
  }

  /** Back to the live feed (after a replay): the collector, or the fake game, which kept running. */
  function resume() {
    if (liveUrl) connectLive(liveUrl);
    else if (game) {
      source.value = "fake";
      hooks.reset();
      agents.value = [];
      for (const b of fakeHistory) ingest(b);
    }
  }

  /** Detaches the live feed to replay a session. The fake game keeps running, unseen. */
  function enterReplay() {
    disconnectLive();
    lastBatchT.clear();
    source.value = "session";
  }

  /** "Trigger" (API and fake game; no longer a button on the page). */
  async function trigger(reason = "page button") {
    if (source.value === "fake") return triggerFake(reason);
    await fetch(`/api/trigger?reason=${encodeURIComponent(reason)}`, { method: "POST" }).catch(() => undefined);
  }

  /* ----- Fake game ----- */

  let game: FakeGame | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let fakeHistory: Batch[] = [];
  const scenario = shallowRef<Scenario | null>(null);

  function startFake(next: Scenario, tickMs = 100) {
    stopFake();
    disconnectLive();
    source.value = "fake";
    hooks.reset();
    agents.value = [];
    scenario.value = next;
    game = new FakeGame(next);
    const g = game;
    timer = setInterval(() => {
      const b = g.next(Date.now());
      fakeHistory.push(b);
      while (fakeHistory[0].t < b.t - FAKE_HISTORY_MS) fakeHistory.shift();
      hooks.onFakeBatch?.(b);
      if (source.value === "fake") ingest(b);
    }, tickMs);
  }

  function stopFake() {
    if (timer) clearInterval(timer);
    timer = undefined;
    game = undefined;
    fakeHistory = [];
  }

  function triggerFake(reason = "page button") {
    game?.trigger(reason);
  }

  const liveAddress = () => liveUrl.replace(/^wss?:\/\//, "").replace(/\/live$/, "");

  if (getCurrentScope())
    onScopeDispose(() => {
      stopFake();
      disconnectLive();
      if (hiddenTimer) clearTimeout(hiddenTimer);
    });

  return {
    source, skipped, agents, blackBoxMs, everConnected, offlineSince, lastContact, retryAt, authRequired, expired, scenario, maxSessions, mcp,
    connectLive, disconnectLive, reconnect, authState, login, signIn, logout, lock, refuse, setHidden, resume, enterReplay, trigger,
    startFake, stopFake, triggerFake, liveAddress, ingest,
  };
}

export type Connection = ReturnType<typeof useConnection>;
