/**
 * Sockpit — observation module (agent) for a Socket.IO server.
 *
 *   import { observe } from "@sockpit/agent";
 *   const io = new Server(httpServer);
 *   observe(io, { collectorUrl: "http://127.0.0.1:4700/ingest" });
 *
 * It never changes the game's logic: it listens to connections, group (room) joins and leaves,
 * messages received and sent, and sends batches to the collector: counters while idle,
 * every event when an admin is watching or after a trigger.
 * No dependencies: Socket.IO types are described structurally below.
 */

import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { performance } from "node:perf_hooks";
import { estimateSize } from "./size.js";
import type { AgentInfo, AgentMode, Batch, CollectorReply, Counters, ObsEvent, Shed, Snapshot, TriggerSource, TypeCounter } from "./types.js";

export type { AgentInfo, AgentMode, Batch, CollectorReply, Counters, ObsEvent, Shed, Snapshot, TriggerSource, TypeCounter } from "./types.js";

/* ---------- Types structurels (compatibles Socket.IO 4.x) ---------- */

type AnyFn = (...args: any[]) => void;

interface BroadcastOptions {
  rooms: Set<string>;
  except?: Set<string>;
  flags?: Record<string, unknown>;
}

interface AdapterLike {
  rooms: Map<string, Set<string>>;
  sids: Map<string, Set<string>>;
  on(event: string, fn: AnyFn): unknown;
  off?(event: string, fn: AnyFn): unknown;
  broadcast(packet: any, opts: BroadcastOptions): unknown;
  broadcastWithAck?(packet: any, opts: BroadcastOptions, ...rest: any[]): unknown;
}

interface SocketLike {
  id: string;
  rooms: Set<string>;
  data?: any;
  onAny(fn: AnyFn): unknown;
  offAny?(fn?: AnyFn): unknown;
  onAnyOutgoing?(fn: AnyFn): unknown;
  offAnyOutgoing?(fn?: AnyFn): unknown;
  on(event: string, fn: AnyFn): unknown;
  /** Socket.IO 4.x: called after the onAny listeners, runs the game's handlers. */
  dispatch?(event: unknown[]): unknown;
  /** Underlying engine.io connection (shared by the namespaces of one client). */
  conn?: ConnLike;
}

interface ConnLike {
  writeBuffer?: unknown[];
  transport?: { writable?: boolean };
  on(event: string, fn: AnyFn): unknown;
  off?(event: string, fn: AnyFn): unknown;
}

interface NamespaceLike {
  name: string;
  adapter: AdapterLike;
  sockets: Map<string, SocketLike>;
  on(event: string, fn: AnyFn): unknown;
  off?(event: string, fn: AnyFn): unknown;
}

interface ServerLike {
  of(name: string): NamespaceLike;
  on(event: string, fn: AnyFn): unknown;
  off?(event: string, fn: AnyFn): unknown;
}

/* ---------- Options ---------- */

/** Collector reply to a batch (see CollectorReply), or nothing. */
export type TransportReply = void | CollectorReply;

export interface ObserveOptions {
  /** Collector URL. Default: $SOCKPIT_URL or http://127.0.0.1:4700/ingest */
  collectorUrl?: string;
  /** Extra HTTP headers (access token). */
  headers?: Record<string, string>;
  /** Replaces the HTTP sender (tests, other transports). */
  transport?: (batch: Batch) => TransportReply | Promise<TransportReply>;
  /** Observed namespaces. Default: ["/"]. "*" = all, including those created later. */
  namespaces?: string[] | "*";
  /** Readable player name, e.g. socket.data.name. Unset by default: players stay anonymous. */
  label?: (socket: SocketLike) => string | undefined;
  /**
   * Group (room) names: "anonymous" (default) replaces them with a fingerprint (HMAC with a random
   * salt, stable for the life of the process); "clear" sends them as is.
   */
  groupNames?: "anonymous" | "clear";
  /** Batch send interval. Default: 100 ms. */
  flushIntervalMs?: number;
  /** Player/group snapshot interval. Default: 10,000 ms. */
  snapshotIntervalMs?: number;
  /**
   * Minimum delay between two snapshots requested by the collector (or after an outage).
   * A faulty or malicious collector cannot force one on every batch. Default: 1,000 ms.
   */
  minSnapshotIntervalMs?: number;
  /** Maximum buffer size; beyond it, events are dropped and counted. Default: 100,000. */
  maxBuffer?: number;
  /** "estimate" (default) or "off" to skip size computation. */
  size?: "estimate" | "off";
  /** Identifier of this server. Default: hostname:pid. */
  id?: string;
  /**
   * "auto" (default): light idle mode until the collector asks for detail.
   * "detail": every event is always sent (tests, explicit use).
   */
  mode?: "auto" | "detail";
  /** Counter interval, and batch interval while idle. Default: 1,000 ms. */
  countersIntervalMs?: number;
  /** Maximum number of event types counted per window; beyond it: "(other)". Default: 200. */
  maxTypes?: number;
  /**
   * Buffer of the last seconds, kept in memory while idle without sending anything, for
   * error-triggered recording. false = disabled.
   * Default: 30,000 ms, capped at 16 MB (estimated memory footprint of the events).
   */
  recent?: false | { ms?: number; maxBytes?: number };
  /** How long detail is sent after a trigger. Default: 30,000 ms. */
  recordMs?: number;
  /**
   * Written to the network (prototype): reports packets that waited at least `slowMs` in a
   * client's send queue before being written, and those never written when it disconnects.
   * Default: { slowMs: 50 }. false = disabled.
   */
  wire?: false | { slowMs?: number };
  /**
   * Cause → effect link: each send carries the `id` of the incoming message whose handler
   * produced it, even after an await (AsyncLocalStorage). Default: true.
   */
  cause?: boolean;
  /**
   * Cost ceiling of the module, as a share of one core (0.03 = 3%). The module estimates its own cost
   * (time spent in its listeners, measured on one call in 32, and in batch preparation)
   * over a sliding window of `windowMs`. Above the ceiling, it first disables network write
   * tracking (its listeners, called on every packet, are what costs), then the
   * cause → effect link, and reports it in the counters (`load`).
   * It restores them, in reverse order, once its cost has stayed below half the ceiling for
   * at least `holdMs` (doubled on each relapse, 10 minutes at most).
   * Default: { maxCpu: 0.03, windowMs: 5,000, holdMs: 30,000 }. false = no ceiling.
   */
  budget?: false | { maxCpu?: number; windowMs?: number; holdMs?: number };
  /** Automatic triggers. */
  triggers?: {
    /** Uncaught exception and unhandled promise rejection. Default: true. */
    errors?: boolean;
    /** Message larger than this estimated size (bytes). Default: 512 KiB. false = disabled. */
    maxMessageBytes?: number | false;
    /**
     * Burst of abnormal disconnections (ping timeout, transport closed or errored):
     * at least `min` within `windowMs`, and at least `ratio` of the players. Default: 20 in 5 s and 10%.
     */
    disconnectBurst?: false | { windowMs?: number; min?: number; ratio?: number };
    /**
     * Repeated triggers: the same trigger again (same source, same reason up to numbers and ids)
     * less than `repeatMs` after its previous occurrence is only counted. It does not resend the
     * last-seconds buffer nor switch to detail: the repeats leave grouped with the next batch
     * (one `trigger` event with `count`). Keeps an error that repeats under heavy traffic from
     * flooding the game, the network and the collector. Triggers from the collector (button, AI)
     * are never grouped. Default: 600,000 ms (10 minutes). false = every trigger counts.
     */
    repeatMs?: number | false;
  };
}

export interface ObserverStats {
  events: number;
  dropped: number;
  batchesSent: number;
  batchesFailed: number;
  buffered: number;
  mode: AgentMode;
  /** events kept in the last-seconds buffer, and their estimated footprint */
  recent: number;
  recentBytes: number;
  /**
   * triggered recordings; repeats of an earlier trigger counted without recording again (`repeatMs`);
   * different triggers ignored (more than 100 during one recording)
   */
  triggers: number;
  triggersGrouped: number;
  triggersSuppressed: number;
  /** estimated module cost over the last window (% of one core), and features cut by the ceiling */
  cpu: number;
  shed: Shed[];
}

export interface Observer {
  stats(): ObserverStats;
  /** Sends whatever is buffered right away. */
  flush(): Promise<void>;
  /** Triggers a recording: sends the last seconds, then detail. */
  trigger(reason: string, source?: TriggerSource): void;
  /** Detaches the module and sends the last batch. */
  stop(): Promise<void>;
}

/* ---------- Module ---------- */

/** Servers already observed: a second attach returns the same observer. */
const active = new WeakMap<object, Observer>();

/**
 * Triggers a recording on every observed server of this process.
 * Without depending on the module, the game can also write: process.emit("sockpit:trigger", "reason").
 */
export function trigger(reason: string): void {
  (process as NodeJS.EventEmitter).emit(TRIGGER_EVENT, reason);
}

/* Process listeners shared by all observers: only one of each, whatever the number
   of servers (avoids Node's MaxListenersExceeded warning). */
type CrashHandler = (err: unknown, origin: string) => void;
type TriggerHandler = (reason: string) => void;
const crashHandlers = new Set<CrashHandler>();
const triggerHandlers = new Set<TriggerHandler>();
const TRIGGER_EVENT = "sockpit:trigger";

// Called from process.emit: an error here would reach the game (or get in the way of its exit).
function onProcessCrash(err: unknown, origin: string) {
  for (const h of crashHandlers) {
    try {
      h(err, origin);
    } catch {
      /* never get in the way of the process exiting */
    }
  }
}
function onProcessTrigger(reason: unknown) {
  for (const h of triggerHandlers) {
    try {
      h(String(reason));
    } catch {
      /* never break the game */
    }
  }
}
function addProcessHandlers(crash: CrashHandler | undefined, trig: TriggerHandler): () => void {
  // uncaughtExceptionMonitor does not change Node's behavior: the exception stays uncaught
  // and the process exits as it would without the module. A rejected promise with no
  // "unhandledRejection" listener in the game ends up here too (origin = "unhandledRejection", Node ≥ 15).
  // Never listen to uncaughtException or unhandledRejection: their mere presence changes Node.
  if (crash) {
    if (crashHandlers.size === 0) process.on("uncaughtExceptionMonitor", onProcessCrash);
    crashHandlers.add(crash);
  }
  if (triggerHandlers.size === 0) process.on(TRIGGER_EVENT as "message", onProcessTrigger);
  triggerHandlers.add(trig);
  return () => {
    if (crash && crashHandlers.delete(crash) && crashHandlers.size === 0)
      process.off("uncaughtExceptionMonitor", onProcessCrash);
    if (triggerHandlers.delete(trig) && triggerHandlers.size === 0) process.off(TRIGGER_EVENT as "message", onProcessTrigger);
  };
}

/** True if this server is already observed (by observe() or by startup loading). */
export function isObserved(server: object): boolean {
  return active.has(server);
}

/**
 * Attaches the module to a Socket.IO 4.x server (the `io` from `new Server(...)`).
 * Called twice on the same server, it returns the existing observer (no double counting).
 */
export function observe(server: { of(name: string): unknown }, options: ObserveOptions = {}): Observer {
  const existing = active.get(server);
  if (existing) return existing;
  const io = server as unknown as ServerLike;
  const collectorUrl =
    options.collectorUrl ?? process.env.SOCKPIT_URL ?? "http://127.0.0.1:4700/ingest";
  const flushIntervalMs = options.flushIntervalMs ?? 100;
  const snapshotIntervalMs = options.snapshotIntervalMs ?? 10_000;
  const minSnapshotIntervalMs = options.minSnapshotIntervalMs ?? 1_000;
  const maxBuffer = options.maxBuffer ?? 100_000;
  const measure = options.size !== "off";
  const fixedDetail = options.mode === "detail";
  const countersIntervalMs = options.countersIntervalMs ?? 1_000;
  const maxTypes = options.maxTypes ?? 200;
  const recentMs = options.recent === false ? 0 : (options.recent?.ms ?? 30_000);
  const recentMaxBytes = options.recent === false ? 0 : (options.recent?.maxBytes ?? 16 * 1024 * 1024);
  const recordMs = options.recordMs ?? 30_000;
  const causes = options.cause === false ? undefined : new AsyncLocalStorage<number>();
  const slowWriteMs = options.wire === false ? Infinity : (options.wire?.slowMs ?? 50);
  const budget = options.budget === false ? undefined : {
    maxCpu: options.budget?.maxCpu ?? 0.03,
    windowMs: options.budget?.windowMs ?? 5_000,
    holdMs: options.budget?.holdMs ?? 30_000,
  };
  // engine.io connections already tracked (one connection carries one socket per namespace).
  const wired = new WeakSet<object>();
  const unwritten = new WeakMap<object, () => number>();
  let wireStats = { delayed: 0, maxWaitMs: 0, unsent: 0 };
  // Coarse clock (10 ms) for network writes: called on every packet, Date.now()
  // would cost more than the precision is worth (default threshold: 50 ms).
  let coarseNow = Date.now();
  let inSeq = 0;
  // Features cut by the cost ceiling (see "Cost ceiling").
  let causeOn = causes !== undefined;
  let wireOn = slowWriteMs !== Infinity;
  /** "Written to the network" hooks of each connection, to cut and restore them. */
  const wireLinks = new Set<{ on(): void; off(): void }>();
  /** Adds the link to the incoming message being handled, if any. */
  const withCause = (e: ObsEvent): ObsEvent => {
    const c = causeOn ? causes?.getStore() : undefined;
    if (c !== undefined) (e as { cause?: number }).cause = c;
    return e;
  };
  const watchErrors = options.triggers?.errors !== false;
  const maxMessageBytes = options.triggers?.maxMessageBytes === false ? Infinity : (options.triggers?.maxMessageBytes ?? 512 * 1024);
  const burst = options.triggers?.disconnectBurst === false ? undefined : {
    windowMs: options.triggers?.disconnectBurst?.windowMs ?? 5_000,
    min: options.triggers?.disconnectBurst?.min ?? 20,
    ratio: options.triggers?.disconnectBurst?.ratio ?? 0.1,
  };
  const repeatMs = options.triggers?.repeatMs === false ? 0 : (options.triggers?.repeatMs ?? 10 * 60_000);
  const agent: AgentInfo = { id: options.id ?? `${hostname()}:${process.pid}`, host: hostname(), pid: process.pid, lib: "socket.io" };
  const clearGroups = options.groupNames === "clear";
  const groupSalt = randomBytes(16);
  const groupCache = new Map<string, string>();

  const http = options.transport ? undefined : httpTransport(collectorUrl, options.headers ?? {});
  const send = options.transport ?? http!.send;

  let buffer: ObsEvent[] = [];
  let dropped = 0;
  let seq = 0;
  let inFlight = false;
  let lastSnapshot = 0;
  // Requested snapshot (collector or outage) and time the last requested snapshot was sent.
  let snapshotWanted = false;
  let lastForcedSnapshot = -Infinity;
  const stats = { events: 0, dropped: 0, batchesSent: 0, batchesFailed: 0, triggers: 0, triggersGrouped: 0, triggersSuppressed: 0 };
  const cleanups: (() => void)[] = [];
  const observed = new Map<string, NamespaceLike>();

  let stopped = false;
  let detail = fixedDetail;
  let collectorDetail = false;
  // Recording in progress after a trigger: detail sent until this time.
  let recordingUntil = 0;
  let triggersInRecording = 0;

  /* ----- Last-seconds buffer (idle) ----- */

  let ring: ObsEvent[] = [];
  let ringStart = 0;
  let ringBytes = 0;

  const forget = (until: number) => {
    while (ringStart < ring.length && (ringBytes > recentMaxBytes || ring[ringStart].t < until)) {
      ringBytes -= eventCost(ring[ringStart]);
      ring[ringStart++] = undefined as unknown as ObsEvent;
    }
    // Amortized compaction: the head of the array is released by halves.
    if (ringStart > 1024 && ringStart * 2 > ring.length) {
      ring = ring.slice(ringStart);
      ringStart = 0;
    }
  };

  const remember = (e: ObsEvent) => {
    ring.push(e);
    ringBytes += eventCost(e);
    forget(e.t - recentMs);
  };

  const takeRecent = (now: number): ObsEvent[] => {
    forget(now - recentMs);
    const out = ringStart === 0 ? ring : ring.slice(ringStart);
    ring = [];
    ringStart = 0;
    ringBytes = 0;
    return out;
  };

  /* ----- Counters (idle and detail) ----- */

  // direction → event name → counter. Reset each time counters are sent.
  let byDir = { in: new Map<string, TypeCounter>(), out: new Map<string, TypeCounter>(), bcast: new Map<string, TypeCounter>() };
  let typeCount = 0;
  let countersFrom = Date.now();
  // The first batch leaves immediately: the collector can ask for detail without waiting.
  let lastCountersSent = -Infinity;

  const count = (dir: TypeCounter["dir"], ev: string, bytes: number, deliveries: number) => {
    const map = byDir[dir];
    let c = map.get(ev);
    if (!c) {
      // Event names come from clients: their number is capped.
      if (typeCount >= maxTypes) ev = OTHER;
      c = map.get(ev);
      if (!c) {
        c = { dir, ev, n: 0, bytes: 0, deliveries: 0 };
        map.set(ev, c);
        typeCount++;
      }
    }
    c.n++;
    c.bytes += bytes;
    c.deliveries += deliveries;
  };

  const takeCounters = (now: number): Counters => {
    const types: TypeCounter[] = [];
    for (const map of Object.values(byDir)) for (const c of map.values()) types.push(c);
    let players = 0;
    let groups = 0;
    for (const nsp of observed.values()) {
      try {
        players += nsp.sockets.size;
        const adapter = nsp.adapter;
        // Each socket's personal room carries its id: it is not a group.
        for (const [room, members] of adapter.rooms) if (members.size > 0 && !adapter.sids.has(room)) groups++;
      } catch {
        /* unreadable state: partial counters */
      }
    }
    const counters: Counters = { from: countersFrom, to: now, players, groups, types };
    if (budget) {
      counters.load = { cpu: Math.round(lastLoad * 10_000) / 100 };
      const shed = shedList();
      if (shed.length) counters.load.shed = shed;
    }
    if (slowWriteMs !== Infinity) {
      counters.wire = wireStats;
      wireStats = { delayed: 0, maxWaitMs: 0, unsent: 0 };
    }
    byDir = { in: new Map(), out: new Map(), bcast: new Map() };
    typeCount = 0;
    countersFrom = now;
    return counters;
  };

  const push = (e: ObsEvent) => {
    if (stopped) return;
    stats.events++;
    if (e.k === "in") count("in", e.ev ?? UNNAMED, e.bytes, 0);
    else if (e.k === "out") count("out", e.ev ?? UNNAMED, e.bytes, 1);
    else if (e.k === "bcast") count("bcast", e.ev ?? UNNAMED, e.bytes, e.n);
    if (!detail) {
      // Idle: only counters leave; detail stays in memory for a few seconds.
      if (recentMs > 0) remember(e);
    } else if (buffer.length >= maxBuffer) {
      dropped++;
      stats.dropped++;
    } else {
      buffer.push(e);
    }
    if ((e.k === "in" || e.k === "out" || e.k === "bcast") && e.bytes > maxMessageBytes) {
      fire("anomaly", `message too large: ${e.k} "${e.ev ?? UNNAMED}", ${e.bytes} bytes estimated`);
    }
  };

  /* ----- Triggering a recording ----- */

  /**
   * Triggers seen lately, by fingerprint (insertion order = oldest first): time of the last
   * occurrence, and repeats not sent yet. At most MAX_TRIGGER_FINGERPRINTS.
   */
  const recentTriggers = new Map<string, { last: number; pending: number; source: TriggerSource; reason: string }>();
  let pendingRepeats = 0;

  /** Repeats counted since the last batch: one `trigger` event with `count` per fingerprint. */
  const takeRepeats = (now: number) => {
    for (const [fp, r] of recentTriggers) {
      if (r.pending > 0) {
        buffer.push({ k: "trigger", t: r.last, source: r.source, reason: r.reason, count: r.pending });
        r.pending = 0;
      } else if (now - r.last >= repeatMs) {
        recentTriggers.delete(fp);
      }
    }
    pendingRepeats = 0;
  };

  /** true: same trigger as a recent one, counted (nothing else to do). */
  const isRepeat = (source: TriggerSource, reason: string, now: number): boolean => {
    if (repeatMs <= 0 || source === "collector") return false;
    const fp = triggerFingerprint(source, reason);
    const seen = recentTriggers.get(fp);
    if (seen && now - seen.last < repeatMs) {
      seen.last = now;
      seen.reason = reason;
      seen.pending++;
      pendingRepeats++;
      stats.triggersGrouped++;
      return true;
    }
    if (seen) {
      recentTriggers.delete(fp);
    } else if (recentTriggers.size >= MAX_TRIGGER_FINGERPRINTS) {
      const [oldest, r] = recentTriggers.entries().next().value!;
      if (r.pending > 0) buffer.push({ k: "trigger", t: r.last, source: r.source, reason: r.reason, count: r.pending });
      recentTriggers.delete(oldest);
    }
    recentTriggers.set(fp, { last: now, pending: 0, source, reason });
    return false;
  };

  /**
   * Sends the last seconds kept in memory, then detail for recordMs.
   * `sync`: the process is about to exit (uncaught exception); synchronous best-effort send.
   */
  const fire = (source: TriggerSource, reason: string, sync = false) => {
    if (stopped) return;
    const now = Date.now();
    const clipped = clip(reason, MAX_REASON_LENGTH);
    if (isRepeat(source, clipped, now)) {
      if (sync) {
        // The process is exiting: the count leaves now.
        takeRepeats(now);
        sendNowSync();
      }
      return;
    }
    const e: ObsEvent = { k: "trigger", t: now, source, reason: clipped };
    if (now < recordingUntil) {
      // Already recording: the trigger is noted, without restarting (capped count).
      if (triggersInRecording++ < MAX_TRIGGERS_PER_RECORDING) push(e);
      else stats.triggersSuppressed++;
      if (sync) sendNowSync();
      return;
    }
    stats.triggers++;
    triggersInRecording = 1;
    recordingUntil = now + recordMs;
    if (!detail) {
      const history = takeRecent(now);
      history.push(e);
      // The buffer may still hold the end of a previous (older) recording.
      buffer = buffer.length ? buffer.concat(history) : history;
      setDetail(true);
    } else {
      push(e);
    }
    if (sync) sendNowSync();
    else void flush();
  };

  /** Synchronous send of the whole buffer, when the process is exiting. */
  const sendNowSync = () => {
    try {
      const batch: Batch = {
        v: 1, agent, seq: seq++, t: Date.now(), mode: "detail", dropped, events: buffer,
      };
      buffer = [];
      dropped = 0;
      if (options.transport) void Promise.resolve(options.transport(batch)).catch(() => {});
      else http!.sendSync(batch);
    } catch {
      /* best effort */
    }
  };

  const onCrash: CrashHandler = (err, origin) => {
    try {
      // The game has its own uncaughtException listener: the process keeps running, normal send.
      const exits = process.listenerCount("uncaughtException") === 0;
      fire(origin === "unhandledRejection" ? "rejection" : "error", describeError(err), exits);
    } catch {
      /* never get in the way of the process exiting */
    }
  };
  cleanups.push(addProcessHandlers(watchErrors ? onCrash : undefined, (reason) => fire("game", reason)));

  /* ----- Burst of abnormal disconnections ----- */

  let abnormal: number[] = [];
  const onDisconnectReason = (reason: string) => {
    if (!burst || !ABNORMAL_DISCONNECT.has(reason)) return;
    const now = Date.now();
    abnormal.push(now);
    if (abnormal.length > 1 && abnormal[0] < now - burst.windowMs) abnormal = abnormal.filter((t) => t >= now - burst.windowMs);
    if (abnormal.length < burst.min) return;
    let players = 0;
    for (const nsp of observed.values()) players += nsp.sockets.size;
    if (abnormal.length < burst.ratio * (players + abnormal.length)) return;
    const n = abnormal.length;
    abnormal = [];
    fire("anomaly", `disconnection burst: ${n} in ${burst.windowMs / 1000} s (${reason})`);
  };

  /* ----- Cost ceiling ----- */

  // The module measures the time spent in its listeners on one call in SAMPLE_EVERY (two clock
  // reads per measured call), and batch preparation in full (few calls).
  // Not measured: the cost of the cause → effect link spread across the game's promises
  // (AsyncLocalStorage), listener dispatch by EventEmitters, writes to the HTTP socket.
  let calls = 0;
  let sampledCalls = 0;
  let sampledMs = 0;
  let directMs = 0;
  let loadFrom = performance.now();
  let loadSlots: { ms: number; dur: number }[] = [];
  let lastLoad = 0;
  let shedLevel = 0;
  let lastShedChange = -Infinity;
  let lastRestore = -Infinity;
  let holdMs = budget?.holdMs ?? 0;

  const shedList = (): Shed[] => SHED_ORDER.slice(0, shedLevel).filter((f) => (f === "cause" ? causes !== undefined : slowWriteMs !== Infinity));

  /** Cuts (true) or restores (false) a costly feature. */
  const applyShed = (feature: Shed, off: boolean) => {
    if (feature === "cause" && causes) {
      causeOn = !off;
      // With no active context, AsyncLocalStorage stops tracking promises (restored by run()).
      if (off) causes.disable();
    } else if (feature === "wire" && slowWriteMs !== Infinity) {
      wireOn = !off;
      for (const link of wireLinks) off ? link.off() : link.on();
      setWireClock(!off);
    }
  };

  /** Called about once per second: estimates the cost and cuts or restores. */
  const evaluateLoad = () => {
    if (!budget) return;
    const now = performance.now();
    const ms = (sampledCalls > 0 ? (sampledMs / sampledCalls) * calls : 0) + directMs;
    calls = sampledCalls = 0;
    sampledMs = directMs = 0;
    loadSlots.push({ ms, dur: now - loadFrom });
    loadFrom = now;
    let total = 0;
    let span = 0;
    for (let i = loadSlots.length - 1; i >= 0; i--) {
      total += loadSlots[i].ms;
      span += loadSlots[i].dur;
      if (span >= budget.windowMs) {
        loadSlots = loadSlots.slice(i);
        break;
      }
    }
    if (span <= 0) return;
    lastLoad = total / span;
    // Incomplete window (startup, or right after a change): wait.
    if (span < budget.windowMs) return;
    if (lastLoad > budget.maxCpu && shedLevel < SHED_ORDER.length) {
      // Relapse shortly after a restore: wait longer next time.
      if (now - lastRestore < holdMs + budget.windowMs) holdMs = Math.min(holdMs * 2, MAX_HOLD_MS);
      applyShed(SHED_ORDER[shedLevel++], true);
      lastShedChange = now;
      loadSlots = [];
    } else if (shedLevel > 0 && lastLoad < budget.maxCpu / 2 && now - lastShedChange >= holdMs) {
      applyShed(SHED_ORDER[--shedLevel], false);
      lastShedChange = lastRestore = now;
      loadSlots = [];
    }
  };

  /** Measures one listener call in SAMPLE_EVERY. */
  const timed = <F extends AnyFn>(fn: F): F => {
    if (!budget) return fn;
    return ((...args: any[]) => {
      if ((++calls & (SAMPLE_EVERY - 1)) !== 0) return fn(...args);
      const t0 = performance.now();
      try {
        return fn(...args);
      } finally {
        // A measured call counts for SAMPLE_EVERY: a GC pause landing in it would be
        // multiplied as much. A module listener takes a few microseconds: cap it.
        sampledMs += Math.min(performance.now() - t0, MAX_SAMPLE_MS);
        sampledCalls++;
      }
    }) as F;
  };

  /**
   * Wraps a listener attached to the game: a module error never reaches the game.
   * Its cost is measured for the ceiling.
   */
  const safe = <F extends AnyFn>(fn: F): F =>
    timed(((...args: any[]) => {
      try {
        fn(...args);
      } catch {
        /* the module must never break the game */
      }
    }) as F);

  const sizeOf = (data: readonly unknown[]) => (measure ? estimateSize(data) : 0);

  const safeLabel = (socket: SocketLike): string | undefined => {
    if (!options.label) return undefined;
    try {
      return options.label(socket);
    } catch {
      return undefined;
    }
  };

  /* ----- Observing a namespace ----- */

  /**
   * Name of a room in the format: the id of a connected socket (personal room) designates a client
   * and stays as is; a real group is anonymized, unless groupNames: "clear".
   */
  const groupName = (nsp: NamespaceLike, room: unknown): string => {
    const name = String(room);
    if (clearGroups || nsp.sockets.has(name)) return name;
    let hashed = groupCache.get(name);
    if (hashed === undefined) {
      if (groupCache.size >= 10_000) groupCache.clear();
      hashed = "g-" + createHmac("sha256", groupSalt).update(name).digest("hex").slice(0, 12);
      groupCache.set(name, hashed);
    }
    return hashed;
  };

  const watchNamespace = (nsp: NamespaceLike) => {
    if (observed.has(nsp.name)) return;
    observed.set(nsp.name, nsp);
    const ns = nsp.name;

    const group = (room: unknown) => groupName(nsp, room);

    // Broadcast depth in progress: during a broadcast, the adapter calls the outgoing
    // listeners of each recipient. They are ignored; the broadcast counts as one.
    let broadcasting = 0;

    const attachSocket = (socket: SocketLike) => {
      const connected: Extract<ObsEvent, { k: "connect" }> = { k: "connect", t: Date.now(), ns, sid: socket.id };
      push(connected);
      // The module is attached before the game's handlers: the player's name
      // (socket.data.name…) is only known after them. It is read right after.
      if (options.label) queueMicrotask(() => { connected.label = safeLabel(socket); });

      // Incoming message waiting for dispatch(): set by onIn, picked up right after by dispatch.
      let pending: number | undefined;
      const onIn: AnyFn = safe((event: string, ...args: unknown[]) => {
        const e: ObsEvent = { k: "in", t: Date.now(), ns, sid: socket.id, ev: evName(event), bytes: sizeOf([event, ...args]) };
        if (causeOn) pending = e.id = ++inSeq;
        push(e);
      });
      socket.onAny(onIn);

      // Socket.IO calls the onAny listeners then dispatch(), which runs the game's handlers
      // on the next tick. By running dispatch() in the message's context, everything its
      // handlers send (even after an await) carries its id.
      const originalDispatch = socket.dispatch;
      if (causes && typeof originalDispatch === "function") {
        const store = causes;
        const dispatch = function (this: SocketLike, ...args: [unknown[]]) {
          const id = pending;
          pending = undefined;
          if (id === undefined) return originalDispatch.apply(this, args);
          return store.run(id, () => originalDispatch.apply(this, args));
        };
        socket.dispatch = dispatch;
        cleanups.push(() => {
          if (socket.dispatch === dispatch) socket.dispatch = originalDispatch;
        });
      }

      const onOut: AnyFn = safe((event: string, ...args: unknown[]) => {
        if (broadcasting > 0) return;
        push(withCause({ k: "out", t: Date.now(), ns, sid: socket.id, ev: evName(event), bytes: sizeOf([event, ...args]) }));
      });
      socket.onAnyOutgoing?.(onOut);

      // Network writes. engine.io puts each packet in the connection's queue
      // ("packetCreate"), flushes it to the transport as soon as it is free ("flush"), and the
      // transport emits "drain" once the batch is written (ws.send callback: data accepted
      // by the OS). A batch that takes long between being queued and "drain" signals a
      // slow client or a saturated network.
      const conn = slowWriteMs !== Infinity ? socket.conn : undefined;
      let wireLink: { on(): void; off(): void } | undefined;
      if (conn && typeof conn.on === "function" && !wired.has(conn)) {
        wired.add(conn);
        // Called for every packet: numbers only (no allocated object), coarse clock.
        let queuedSince = -1; // first packet queued while the transport was busy
        let sendingSince = -1; // batch handed to the transport, waiting for "drain"
        let sendingPackets = 0;
        const onPacket: AnyFn = timed(() => {
          if (queuedSince < 0 && conn.transport && !conn.transport.writable) queuedSince = coarseNow;
        });
        const onFlush: AnyFn = timed((wbuf: unknown[]) => {
          sendingSince = queuedSince >= 0 ? queuedSince : coarseNow;
          sendingPackets = Array.isArray(wbuf) ? wbuf.length : 0;
          queuedSince = -1;
        });
        const onDrain: AnyFn = safe(() => {
          if (sendingSince < 0) return;
          const waitMs = coarseNow - sendingSince;
          const packets = sendingPackets;
          sendingSince = -1;
          sendingPackets = 0;
          if (waitMs < slowWriteMs) return;
          const now = Date.now();
          wireStats.delayed++;
          if (waitMs > wireStats.maxWaitMs) wireStats.maxWaitMs = waitMs;
          push({ k: "wire", t: now, ns, sid: socket.id, packets, waitMs });
        });
        // The transport changes when upgrading from polling to WebSocket ("upgrade").
        let transport: (ConnLike["transport"] & { on?: ConnLike["on"]; off?: ConnLike["off"] }) | undefined;
        const onUpgrade: AnyFn = safe((next: typeof transport) => {
          transport?.off?.("drain", onDrain);
          transport = next;
          transport?.on?.("drain", onDrain);
        });
        // Attached or detached by the cost ceiling (a listener called on every packet costs
        // mostly by being called: it is removed rather than left doing nothing).
        let linked = false;
        const link = {
          on() {
            if (linked) return;
            linked = true;
            transport = conn.transport as typeof transport;
            transport?.on?.("drain", onDrain);
            conn.on("packetCreate", onPacket);
            conn.on("flush", onFlush);
            conn.on("upgrade", onUpgrade);
          },
          off() {
            if (!linked) return;
            linked = false;
            conn.off?.("packetCreate", onPacket);
            conn.off?.("flush", onFlush);
            conn.off?.("upgrade", onUpgrade);
            transport?.off?.("drain", onDrain);
            transport = undefined;
            queuedSince = sendingSince = -1;
            sendingPackets = 0;
          },
        };
        wireLink = link;
        wireLinks.add(link);
        if (wireOn) link.on();
        cleanups.push(() => {
          link.off();
          wireLinks.delete(link);
        });
        // Packets never written: still queued, or handed to the transport without "drain".
        unwritten.set(conn, () => (Array.isArray(conn.writeBuffer) ? conn.writeBuffer.length : 0) + sendingPackets);
      }

      socket.on("disconnect", safe((reason: unknown) => {
        const e: ObsEvent = { k: "disconnect", t: Date.now(), ns, sid: socket.id, reason: String(reason) };
        // engine.io keeps the send queue until the tick after closing: whatever remains there,
        // plus the batch handed to the transport without confirmation, was never written to the network.
        const count = conn ? unwritten.get(conn) : undefined;
        const unsent = count ? count() : 0;
        if (unsent > 0) {
          e.unsent = unsent;
          wireStats.unsent += unsent;
        }
        push(e);
        onDisconnectReason(String(reason));
        if (wireLink) {
          wireLinks.delete(wireLink);
          wireLink.off();
        }
      }));

      cleanups.push(() => {
        socket.offAny?.(onIn);
        socket.offAnyOutgoing?.(onOut);
      });
    };

    const onConnection: AnyFn = safe((socket: SocketLike) => attachSocket(socket));
    nsp.on("connection", onConnection);
    cleanups.push(() => nsp.off?.("connection", onConnection));
    for (const socket of nsp.sockets.values()) attachSocket(socket);

    // Broadcasts and rooms: everything goes through the namespace's adapter.
    const record = (adapter: AdapterLike, packet: any, opts: BroadcastOptions) => {
      const data: unknown[] = Array.isArray(packet?.data) ? packet.data : [];
      const rooms = opts?.rooms ?? new Set<string>();
      const except = opts?.except ?? new Set<string>();
      push(withCause({
        k: "bcast",
        t: Date.now(),
        ns,
        from: inferSender(except, nsp),
        groups: [...rooms].map(group),
        except: [...except].map(group),
        ev: evName(data[0] ?? ""),
        bytes: sizeOf(data),
        n: countRecipients(adapter, rooms, except),
      }));
    };

    const recordTimed = timed(record);

    /** Attaches the module to an adapter; returns a way to detach it. */
    const instrumentAdapter = (adapter: AdapterLike): (() => void) => {
      const undo: (() => void)[] = [];

      // Room joins and leaves (each socket's personal room is ignored).
      const onJoin: AnyFn = safe((room: string, sid: string) => {
        if (room !== sid) push(withCause({ k: "join", t: Date.now(), ns, sid, group: group(room) }));
      });
      const onLeave: AnyFn = safe((room: string, sid: string) => {
        if (room !== sid) push(withCause({ k: "leave", t: Date.now(), ns, sid, group: group(room) }));
      });
      adapter.on("join-room", onJoin);
      adapter.on("leave-room", onLeave);
      undo.push(() => {
        adapter.off?.("join-room", onJoin);
        adapter.off?.("leave-room", onLeave);
      });

      // Broadcasts: wrap broadcast and broadcastWithAck on the adapter instance.
      for (const method of ["broadcast", "broadcastWithAck"] as const) {
        const original = adapter[method];
        if (typeof original !== "function") continue;
        const wrapped = function (this: AdapterLike, packet: any, opts: BroadcastOptions, ...rest: any[]) {
          try {
            recordTimed(adapter, packet, opts);
          } catch {
            /* the module must never break the game */
          }
          broadcasting++;
          try {
            return (original as AnyFn).call(this, packet, opts, ...rest);
          } finally {
            broadcasting--;
          }
        };
        (adapter as any)[method] = wrapped;
        undo.push(() => {
          if ((adapter as any)[method] === wrapped) (adapter as any)[method] = original;
        });
      }
      return () => undo.splice(0).forEach((u) => u());
    };

    // The game may replace the adapter after attaching (io.adapter(createAdapter(...))
    // for Redis): Socket.IO then reassigns nsp.adapter. Follow that replacement.
    let currentAdapter = nsp.adapter;
    let undoAdapter = instrumentAdapter(currentAdapter);
    const descriptor = Object.getOwnPropertyDescriptor(nsp, "adapter");
    if (!descriptor || descriptor.configurable) {
      Object.defineProperty(nsp, "adapter", {
        configurable: true,
        enumerable: true,
        get: () => currentAdapter,
        set: (next: AdapterLike) => {
          undoAdapter();
          currentAdapter = next;
          undoAdapter = instrumentAdapter(next);
        },
      });
      cleanups.push(() => {
        undoAdapter();
        Object.defineProperty(nsp, "adapter", { value: currentAdapter, writable: true, configurable: true, enumerable: true });
      });
    } else {
      cleanups.push(() => undoAdapter());
    }
  };

  /* ----- Namespaces to observe ----- */

  if (options.namespaces === "*") {
    const existing: Map<string, NamespaceLike> | undefined = (io as any)._nsps;
    if (existing) for (const nsp of existing.values()) watchNamespace(nsp);
    else watchNamespace(io.of("/"));
    const onNew: AnyFn = (nsp: NamespaceLike) => watchNamespace(nsp);
    io.on("new_namespace", onNew);
    cleanups.push(() => io.off?.("new_namespace", onNew));
  } else {
    for (const name of options.namespaces ?? ["/"]) watchNamespace(io.of(name));
  }

  /* ----- Sending batches ----- */

  const snapshot = (): Snapshot => {
    const namespaces: Snapshot["namespaces"] = {};
    for (const [name, nsp] of observed) {
      namespaces[name] = {
        sockets: [...nsp.sockets.values()].map((s) => ({
          sid: s.id,
          label: safeLabel(s),
          groups: [...s.rooms].filter((r) => r !== s.id).map((r) => groupName(nsp, r)),
        })),
      };
    }
    return { t: Date.now(), namespaces };
  };

  const flush = async () => {
    if (inFlight) return; // one send at a time; the buffer keeps filling
    const started = budget ? performance.now() : 0;
    const now = Date.now();
    updateDetail(now);
    const countersDue = now - lastCountersSent >= countersIntervalMs;
    // The snapshot (list of players and their groups) is only sent in detail mode.
    const scheduled = detail && now - lastSnapshot >= snapshotIntervalMs;
    const forced = detail && !scheduled && snapshotWanted && now - lastForcedSnapshot >= minSnapshotIntervalMs;
    const needSnapshot = scheduled || forced;
    if (!detail && !countersDue) return; // idle: one batch per counter window
    if (pendingRepeats > 0 || (countersDue && recentTriggers.size)) takeRepeats(now);
    if (buffer.length === 0 && dropped === 0 && !needSnapshot && !countersDue) return;

    // After a trigger, the buffer may hold tens of thousands of events:
    // sent in chunks so a single big JSON doesn't block the game's loop.
    let events = buffer;
    if (buffer.length > MAX_BATCH_EVENTS) {
      events = buffer.slice(0, MAX_BATCH_EVENTS);
      buffer = buffer.slice(MAX_BATCH_EVENTS);
    } else {
      buffer = [];
    }
    const batch: Batch = { v: 1, agent, seq: seq++, t: now, mode: detail ? "detail" : "watch", dropped, events };
    if (countersDue) {
      evaluateLoad();
      batch.counters = takeCounters(now);
      lastCountersSent = now;
    }
    if (needSnapshot) {
      batch.snapshot = snapshot();
      lastSnapshot = now;
      snapshotWanted = false;
      if (forced) lastForcedSnapshot = now;
    }
    dropped = 0;
    inFlight = true;
    try {
      const sending = send(batch);
      // Batch preparation and serialization (synchronous in the HTTP send): counted in full.
      if (budget) directMs += performance.now() - started;
      const reply = await sending;
      stats.batchesSent++;
      // Collector restarted or started late: it asks for the full state.
      if (reply && reply.snapshot) snapshotWanted = true;
      collectorDetail = !!(reply && reply.detail);
      updateDetail(Date.now());
      if (reply && typeof reply.trigger === "string") fire("collector", reply.trigger);
    } catch {
      // Collector missing or slow: the batch is lost and counted in the next one.
      stats.batchesFailed++;
      dropped += batch.dropped + batch.events.length;
      stats.dropped += batch.events.length;
      snapshotWanted = true; // send a snapshot again as soon as the collector is back
      collectorDetail = false; // without a collector, nobody is watching
      updateDetail(Date.now());
    } finally {
      inFlight = false;
    }
  };

  const updateDetail = (now: number) => setDetail(fixedDetail || collectorDetail || now < recordingUntil);

  /** Switches idle ↔ detail. When entering detail, the collector needs the full state. */
  const setDetail = (next: boolean) => {
    if (next === detail) return;
    detail = next;
    // When going back to idle, whatever is left in the buffer (end of a recording) leaves with the next batch.
    if (next) {
      snapshotWanted = true;
      // In detail mode, everything goes to the collector (which keeps its black box): the last-seconds
      // buffer is no longer needed and would needlessly hold several MB. A trigger already emptied it.
      ring = [];
      ringStart = 0;
      ringBytes = 0;
    }
  };

  const timer = setInterval(() => void flush(), flushIntervalMs);
  timer.unref();
  let clock: ReturnType<typeof setInterval> | undefined;
  function setWireClock(on: boolean) {
    if (on && !clock) {
      coarseNow = Date.now();
      clock = setInterval(() => { coarseNow = Date.now(); }, 10);
      clock.unref();
    } else if (!on && clock) {
      clearInterval(clock);
      clock = undefined;
    }
  }
  if (slowWriteMs !== Infinity) setWireClock(true);
  cleanups.push(() => setWireClock(false));

  const observer: Observer = {
    stats: () => ({
      ...stats,
      buffered: buffer.length,
      mode: detail ? "detail" : "watch",
      recent: ring.length - ringStart,
      recentBytes: ringBytes,
      cpu: Math.round(lastLoad * 10_000) / 100,
      shed: shedList(),
    }),
    flush,
    trigger: (reason, source = "game") => {
      try {
        fire(source, String(reason));
      } catch {
        /* never break the game */
      }
    },
    async stop() {
      active.delete(server);
      clearInterval(timer);
      for (const c of cleanups.splice(0)) c();
      while (inFlight) await new Promise((r) => setTimeout(r, 10));
      await flush();
      stopped = true;
      http?.close();
    },
  };
  active.set(server, observer);
  return observer;
}

/* ---------- HTTP sending ---------- */

/**
 * Minimal HTTP client with a kept-alive connection.
 * Lighter than fetch: on the benchmark, fetch cost about 1 CPU point at peak.
 * Idle connections don't keep the process from exiting.
 */
function httpTransport(url: string, headers: Record<string, string>) {
  const target = new URL(url);
  const secure = target.protocol === "https:";
  const agent = secure ? new HttpsAgent({ keepAlive: true, maxSockets: 1 }) : new HttpAgent({ keepAlive: true, maxSockets: 1 });
  const request = secure ? httpsRequest : httpRequest;

  const send = (batch: Batch) =>
    new Promise<TransportReply>((resolve, reject) => {
      const body = JSON.stringify(batch);
      const req = request(
        target,
        {
          method: "POST",
          agent,
          timeout: 2_000,
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", reject);
          res.on("end", () => {
            if (status < 200 || status >= 300) return reject(new Error(`collector ${status}`));
            if (status !== 200 || chunks.length === 0) return resolve(undefined);
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as TransportReply);
            } catch {
              resolve(undefined);
            }
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("collector timeout")));
      req.on("error", reject);
      req.end(body);
    });

  /**
   * Synchronous send, reserved for process exit on an uncaught exception: an async
   * send would not have time to complete. A small Node process makes the request;
   * the game's exit is delayed by at most SYNC_TIMEOUT_MS. NODE_OPTIONS is cleared so
   * the child doesn't load the module in turn.
   */
  const sendSync = (batch: Batch) => {
    execFileSync(process.execPath, ["-e", SYNC_SENDER, url, JSON.stringify(headers)], {
      input: JSON.stringify(batch),
      timeout: SYNC_TIMEOUT_MS,
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env, NODE_OPTIONS: "" },
      windowsHide: true,
    });
  };

  return { send, sendSync, close: () => agent.destroy() };
}

/* ---------- Utilitaires ---------- */

/** Label grouping event types beyond the ceiling. */
const OTHER = "(other)";
/** Label of messages without an event name (raw WebSocket, future sources). */
const UNNAMED = "(unnamed)";
/** Maximum length of an event name (it comes from the client). */
const MAX_EV_LENGTH = 100;

/** Order in which features are cut when the module exceeds its cost ceiling. */
const SHED_ORDER: readonly Shed[] = ["wire", "cause"];
/** One listener call measured in SAMPLE_EVERY (power of 2). */
const SAMPLE_EVERY = 32;
/** Maximum duration kept for a measured call (ms). */
const MAX_SAMPLE_MS = 0.2;
/** Maximum wait before restoring a cut feature. */
const MAX_HOLD_MS = 10 * 60_000;

/** Larger batches sent in several parts (after a trigger). */
const MAX_BATCH_EVENTS = 5_000;
const MAX_REASON_LENGTH = 200;
const MAX_TRIGGERS_PER_RECORDING = 100;
/** Distinct triggers remembered to group their repeats. */
const MAX_TRIGGER_FINGERPRINTS = 1_000;
const SYNC_TIMEOUT_MS = 2_000;
/** Socket.IO disconnect reasons that come neither from the client nor deliberately from the server. */
const ABNORMAL_DISCONNECT = new Set(["ping timeout", "transport close", "transport error", "parse error"]);

/** Child process script for the synchronous send: reads the batch from stdin and posts it. */
const SYNC_SENDER = `
const [url, headers] = process.argv.slice(1);
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const body = Buffer.concat(chunks);
  const target = new URL(url);
  const lib = require(target.protocol === "https:" ? "node:https" : "node:http");
  const req = lib.request(target, { method: "POST", headers: { "content-type": "application/json", "content-length": body.length, ...JSON.parse(headers) } },
    (res) => { res.resume(); res.on("end", () => process.exit(0)); });
  req.on("error", () => process.exit(1));
  req.end(body);
});`;

/**
 * Estimated memory footprint of an event (object, strings), to cap the buffer in bytes.
 * Calibrated on the benchmark: ~12 MB of heap for 63,000 events (≈ 200 bytes each).
 */
function eventCost(e: ObsEvent): number {
  return e.k === "bcast" ? 220 + (e.groups.length + e.except.length) * 40 : 180;
}

/**
 * Fingerprint of a trigger: same source, and same reason once every word that contains a digit
 * is replaced by `#`. Copy of `triggerFingerprint` from @sockpit/protocol (no runtime
 * dependency): the tests check both give the same result.
 */
export function triggerFingerprint(source: string, reason: string): string {
  return `${source}|${reason.replace(/[\w-]*\d[\w-]*/g, "#")}`;
}

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) : s;
}

/** Name and message of an error; never the value of a rejection that isn't an error (could be data). */
function describeError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return `rejected value (${err === null ? "null" : typeof err})`;
}

function evName(event: unknown): string {
  const s = String(event);
  return s.length > MAX_EV_LENGTH ? s.slice(0, MAX_EV_LENGTH) : s;
}

/** socket.to(room).emit excludes the sender: excluding a single connected socket designates it. */
function inferSender(except: Set<string>, nsp: NamespaceLike): string {
  if (except.size === 1) {
    const [only] = except;
    if (nsp.sockets.has(only)) return only;
  }
  return "server";
}

function countRecipients(adapter: AdapterLike, rooms: Set<string>, except: Set<string>): number {
  const excluded = new Set<string>();
  for (const r of except) {
    const members = adapter.rooms.get(r);
    if (members) for (const id of members) excluded.add(id);
  }
  if (rooms.size === 0) {
    let n = 0;
    for (const id of adapter.sids.keys()) if (!excluded.has(id)) n++;
    return n;
  }
  if (rooms.size === 1) {
    const [only] = rooms;
    const members = adapter.rooms.get(only);
    if (!members) return 0;
    if (excluded.size === 0) return members.size;
    let n = 0;
    for (const id of members) if (!excluded.has(id)) n++;
    return n;
  }
  const seen = new Set<string>();
  for (const r of rooms) {
    const members = adapter.rooms.get(r);
    if (members) for (const id of members) if (!excluded.has(id)) seen.add(id);
  }
  return seen.size;
}
