/**
 * Sockpit — collector.
 *
 * - `POST /ingest`: batches from the module (format v1, validated by the TypeBox schema, bounded size,
 *   optional token). The reply tells the module whether someone is watching (`detail`), whether a
 *   snapshot is needed (`snapshot`) and whether to trigger a recording (`trigger`).
 * - Black box: batches of the last minutes (5 by default) in memory, bounded in events.
 * - `GET /live` (WebSocket): the page receives the last seconds, then live batches,
 *   grouped every 100 ms. As long as a page is open, the module sends detail.
 * - `POST /api/trigger`, `GET /api/state`: "record" button and state for the page.
 * - Sessions recorded in SQLite (`/api/sessions…`): freeze the black box, record until
 *   stopped, or automatically around each module trigger (30 s before, 30 s after). A trigger
 *   during a "trigger" session extends it; the same error again is only counted (`regroupMs`).
 *   Summary (`/summary`, JSON or Markdown) and export of a session as a standalone SQLite file
 *   (`/export`), which describes itself: hand it as is to an AI.
 * - MCP server (`/mcp`): an AI queries sessions with predefined tools (mcp.ts).
 * - The built page (packages/web/dist) is served at the root.
 *
 * Only knows the generic concepts of the format (space, client, group): nothing Socket.IO-specific.
 */

import { createReadStream, existsSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import Type from "typebox";
import { BatchSchema, MAX_REASON_LENGTH, triggerFingerprint, type Batch, type CollectorReply, type ObsEvent } from "@sockpit/protocol";
import type { AgentSummary, LiveMessage } from "./live.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore, type SessionInfo, type SessionKind, type SessionOrigin } from "./sessions.js";
import { registerMcp, type McpWriteActions } from "./mcp.js";
import { QueryError } from "./queries.js";
import { summaryMarkdown } from "./derive.js";
import { registerAuth, registerSecurityHeaders, type Auth, type AuthOptions } from "./auth.js";

export interface CollectorOptions {
  /** token expected in `Authorization: Bearer …` on /ingest; unset = no check */
  token?: string;
  /** duration kept in memory (black box). Default: 5 minutes. */
  blackBoxMs?: number;
  /** maximum number of events kept in memory, whatever the duration. Default: 2,000,000. */
  maxEvents?: number;
  /** duration sent to a page that opens. Default: 30 s. */
  historyMs?: number;
  /** grouping of batches towards pages. Default: 100 ms. */
  liveIntervalMs?: number;
  /** maximum size of a received batch (bytes). Default: 16 MiB. */
  bodyLimit?: number;
  /** folder of the built page; unset or missing = no page served */
  webRoot?: string;
  /** Fastify logger. Default: false. */
  logger?: boolean;
  /** beyond this volume pending towards a page (bytes), batches are skipped. Default: 8 MiB. */
  maxPending?: number;
  /** SQLite file for sessions. Default: ":memory:" (lost on exit). */
  dataPath?: string;
  /** maximum duration of a recording. Default: 10 minutes. */
  maxRecordMs?: number;
  /** trigger recording: before and after the `trigger`. Default: 30 s and 30 s. */
  triggerBeforeMs?: number;
  triggerAfterMs?: number;
  /**
   * Repeated errors: a trigger identical to one already recorded (same source, same reason up to
   * numbers and ids) is only counted, as long as the session that recorded it exists and the
   * previous occurrence is less than `regroupMs` old. 0 = every trigger may record. Default: 24 hours.
   * Triggers from the page, the API or an AI (`collector` source) are never grouped.
   */
  regroupMs?: number;
  /** retention of finished sessions. Default: 30 days and 10 sessions (oldest go first). */
  retentionMs?: number;
  maxSessions?: number;
  /**
   * Access to the page and its API: without a password, local host names only; with
   * `password`, login screen and session cookie (auth.ts).
   */
  auth?: AuthOptions;
  /** behind a reverse proxy (HTTPS): trust `X-Forwarded-For` / `X-Forwarded-Proto`. Default: false. */
  trustProxy?: boolean;
  /** MCP server on `/mcp` (on by default); false to turn it off */
  mcp?: false | {
    /** required token (Authorization: Bearer …); unset = local host names only */
    token?: string;
    /** host names accepted without a token, in addition to local names */
    allowedHosts?: string[];
    /** tools that record or trigger (disabled by default) */
    write?: boolean;
    /** limits of these tools; default: 2 min per recording, 20 recordings and 10 triggers per hour */
    limits?: Partial<McpWriteLimits>;
  };
}

export interface McpWriteLimits {
  maxRecordMs: number;
  recordingsPerHour: number;
  triggersPerHour: number;
}

interface Stored {
  at: number;
  batch: Batch;
}

export interface Collector {
  app: FastifyInstance;
  /** open pages */
  viewers(): number;
  stats(): { agents: AgentSummary[]; stored: number; storedEvents: number; viewers: number; rejected: number };
  sessions: SessionStore;
  auth: Auth;
  close(): Promise<void>;
}

/** Above this size, cut a batch sent to a page that opens (in events). */
const MAX_HISTORY_EVENTS = 300_000;
/** at most this many events in the black box sent to a page (its "5 min" view) */
const MAX_BLACKBOX_EVENTS = 600_000;

export async function createCollector(options: CollectorOptions = {}): Promise<Collector> {
  const blackBoxMs = options.blackBoxMs ?? 5 * 60_000;
  const maxEvents = options.maxEvents ?? 2_000_000;
  const historyMs = options.historyMs ?? 30_000;
  const liveIntervalMs = options.liveIntervalMs ?? 100;
  const maxPending = options.maxPending ?? 8 * 1024 * 1024;
  const token = options.token ? Buffer.from(`Bearer ${options.token}`) : undefined;
  const maxRecordMs = options.maxRecordMs ?? 10 * 60_000;
  const triggerBeforeMs = options.triggerBeforeMs ?? 30_000;
  const triggerAfterMs = options.triggerAfterMs ?? 30_000;
  const regroupMs = options.regroupMs ?? 24 * 3600_000;
  const retentionMs = options.retentionMs ?? 30 * 24 * 3600_000;
  const maxSessions = options.maxSessions ?? 10;
  const store = new SessionStore(options.dataPath ?? ":memory:");

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: options.bodyLimit ?? 16 * 1024 * 1024,
    trustProxy: options.trustProxy ?? false,
  }).withTypeProvider<TypeBoxTypeProvider>();
  registerSecurityHeaders(app);
  const auth = await registerAuth(app, options.auth);

  /* ----- State ----- */

  const agents = new Map<string, AgentSummary>();
  const lastSeq = new Map<string, number>();
  /** trigger requested by the page, to pass on to each agent with its next batch */
  const pendingTrigger = new Map<string, string>();
  let blackBox: Stored[] = [];
  let head = 0;
  let storedEvents = 0;
  let rejected = 0;
  const sockets = new Set<LiveSocket>();
  let outbox: Batch[] = [];

  const evict = (now: number) => {
    while (head < blackBox.length && (blackBox[head].at < now - blackBoxMs || storedEvents > maxEvents)) {
      storedEvents -= blackBox[head].batch.events.length;
      blackBox[head++] = undefined as unknown as Stored;
    }
    if (head > 1024 && head * 2 > blackBox.length) {
      blackBox = blackBox.slice(head);
      head = 0;
    }
  };

  const history = (now: number): Batch[] => {
    const out: Batch[] = [];
    let n = 0;
    for (let i = blackBox.length - 1; i >= head; i--) {
      const s = blackBox[i];
      if (s.at < now - historyMs) break;
      n += s.batch.events.length;
      if (n > MAX_HISTORY_EVENTS) break;
      out.push(s.batch);
    }
    return out.reverse();
  };

  /* ----- Receiving batches ----- */

  app.post("/ingest", { schema: { body: BatchSchema } }, async (req, reply) => {
    if (token) {
      const got = Buffer.from(String(req.headers.authorization ?? ""));
      if (got.length !== token.length || !timingSafeEqual(got, token)) {
        rejected++;
        return reply.code(401).send({ error: "invalid token" });
      }
    }
    const batch = req.body as Batch;
    const now = Date.now();
    let a = agents.get(batch.agent.id);
    const unknown = !a;
    if (!a) {
      a = { agent: batch.agent, lastSeen: now, mode: batch.mode, batches: 0, events: 0, dropped: 0, gaps: 0 };
      agents.set(batch.agent.id, a);
    } else if (batch.seq !== lastSeq.get(batch.agent.id)! + 1) {
      a.gaps++;
    }
    lastSeq.set(batch.agent.id, batch.seq);
    a.agent = batch.agent;
    a.lastSeen = now;
    a.mode = batch.mode;
    a.batches++;
    a.events += batch.events.length;
    a.dropped += batch.dropped;
    if (batch.counters) a.lastCounters = batch.counters;

    blackBox.push({ at: now, batch });
    storedEvents += batch.events.length;
    evict(now);
    if (sockets.size > 0) outbox.push(batch);
    try {
      record(batch, now);
    } catch (err) {
      // A failure to write sessions must not deprive the module of its reply.
      app.log.error(err, "writing a batch to sessions");
    }

    const res: CollectorReply = {};
    // Detail while a page is watching or a recording is in progress (started by the API or an
    // AI, with no page open: otherwise the module would stay idle and the session without detail).
    if (sockets.size > 0 || active.size > 0) res.detail = true;
    // Collector (re)started after the module: the full state is missing.
    if (unknown && !batch.snapshot) res.snapshot = true;
    // Recording starting: a snapshot at the beginning, so the replay knows right away
    // who is in which group (otherwise up to 10 s without state).
    if (snapshotWanted.delete(batch.agent.id) && !batch.snapshot) res.snapshot = true;
    const trig = pendingTrigger.get(batch.agent.id);
    if (trig !== undefined) {
      res.trigger = trig;
      pendingTrigger.delete(batch.agent.id);
    }
    return res;
  });

  /* ----- Sessions ----- */

  /** Retention: at the end of each session and every hour (sessions too old). */
  const pruneSessions = () => store.prune(Date.now() - retentionMs, maxSessions);

  /** recordings in progress: id → planned end, and kind */
  const active = new Map<number, { until: number; kind: SessionKind; startedAt: number }>();
  /** agents to ask for a snapshot with their next batch (start of a recording) */
  const snapshotWanted = new Set<string>();
  const askSnapshots = () => { for (const id of agents.keys()) snapshotWanted.add(id); };

  const announce = () => {
    if (sockets.size === 0) return;
    const text = JSON.stringify({ type: "sessions", t: Date.now(), sessions: store.list(), storage: store.storage() } satisfies LiveMessage);
    for (const s of sockets) s.send(text);
  };

  const finish = (id: number, at: number) => {
    active.delete(id);
    try {
      store.finish(id, at);
      pruneSessions();
    } catch (err) {
      app.log.error(err, "ending a session");
    }
    announce();
  };

  /**
   * Copy of the black box from `from` (reception time); the start of the session becomes
   * the first copied event (the black box may cover less than requested).
   */
  const copyBlackBox = (id: number, from: number) => {
    const items: Stored[] = [];
    let first = Infinity;
    for (let i = head; i < blackBox.length; i++) {
      const s = blackBox[i];
      if (s.at < from) continue;
      items.push(s);
      first = Math.min(first, s.at);
      for (const e of s.batch.events) if (e.t < first) first = e.t;
    }
    store.appendMany(id, items);
    if (first !== Infinity) store.setStart(id, first);
  };

  /** Each received batch: added to the recordings in progress; a `trigger` starts one. */
  function record(batch: Batch, now: number) {
    for (const [id, r] of active) {
      if (now > r.until) finish(id, r.until);
      else store.append(id, batch, now);
    }
    for (const e of batch.events) if (e.k === "trigger") onTrigger(e, now);
  }

  /** Sessions list changed outside a start or an end (repeat counted): sent to pages within a second. */
  let listChanged = false;

  /**
   * A trigger, in order:
   * 1. same error as one already recorded (`regroupMs`): counted, nothing recorded, the session in
   *    progress is not extended either (an error repeating in a loop would otherwise keep full detail
   *    for 10 minutes);
   * 2. a "trigger" session is in progress: merged into it, extended (within `maxRecordMs`);
   * 3. otherwise a new session: the last seconds and the next ones.
   */
  function onTrigger(e: Extract<ObsEvent, { k: "trigger" }>, now: number) {
    const n = e.count ?? 1;
    const fp = e.source === "collector" ? undefined : triggerFingerprint(e.source, e.reason);
    if (fp && regroupMs > 0) {
      const g = store.triggerGroup(fp);
      if (g && now - g.lastAt < regroupMs) {
        store.countTrigger(fp, g.sessionId, now, n);
        listChanged = true;
        return;
      }
    }
    for (const [id, r] of active) {
      if (r.kind !== "trigger") continue;
      r.until = Math.min(Math.max(r.until, now + triggerAfterMs), r.startedAt + maxRecordMs);
      if (fp) store.linkTrigger(fp, id, e.source, e.reason, now, n);
      listChanged = true;
      return;
    }
    const from = now - triggerBeforeMs;
    const s = store.create("", "trigger", from, now + triggerAfterMs, `${e.source}: ${e.reason}`);
    active.set(s.id, { until: now + triggerAfterMs, kind: "trigger", startedAt: now });
    // The current batch is already in the black box: the copy includes it.
    copyBlackBox(s.id, from);
    if (fp) store.linkTrigger(fp, s.id, e.source, e.reason, now, n);
    announce();
  }

  // End recordings when no more batches arrive (game stopped after an error).
  let ticks = 0;
  const sessionTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, r] of active) if (now > r.until) finish(id, r.until);
    // During a recording: the page sees its size grow. A repeat counted: its new count.
    if ((active.size && ++ticks % 2 === 0) || listChanged) {
      listChanged = false;
      announce();
    }
  }, 1_000);
  sessionTimer.unref();
  // Sessions from a previous version (batches only): converted in the background, in chunks,
  // without blocking batch reception.
  let backfillTimer: ReturnType<typeof setTimeout> | undefined;
  const backfill = () => {
    backfillTimer = undefined;
    let more = false;
    try {
      more = store.backfillStep();
    } catch (err) {
      app.log.error(err, "converting an old session");
    }
    if (more) {
      backfillTimer = setTimeout(backfill, 5);
      backfillTimer.unref();
    }
  };
  backfill();
  pruneSessions();
  const pruneTimer = setInterval(pruneSessions, 3600_000);
  pruneTimer.unref();

  const Name = Type.Optional(Type.String({ maxLength: 100 }));
  const Id = Type.Object({ id: Type.Integer({ minimum: 1 }) });

  app.get("/api/sessions", async () => store.list());
  app.get("/api/storage", async () => store.storage());

  app.get("/api/sessions/:id", { schema: { params: Id } }, async (req, reply) => {
    const id = (req.params as { id: number }).id;
    const session = store.get(id);
    if (!session) return reply.code(404).send({ error: "unknown session" });
    if (!session.indexed) return reply.code(409).send({ error: "session being converted: try again in a moment" });
    // Batches rebuilt from the stored events (raw batches are not kept).
    return reply.type("application/json").send(JSON.stringify({ session, batches: store.replay(id) }));
  });

  app.get("/api/sessions/:id/summary", {
    schema: { params: Id, querystring: Type.Object({ format: Type.Optional(Type.Union([Type.Literal("json"), Type.Literal("md")])) }) },
  }, async (req, reply) => {
    const id = (req.params as { id: number }).id;
    const sum = store.summary(id);
    if (!sum) return reply.code(404).send({ error: "unknown session" });
    if ((req.query as { format?: string }).format === "md") return reply.type("text/markdown; charset=utf-8").send(summaryMarkdown(sum));
    return sum;
  });

  app.get("/api/sessions/:id/export", {
    schema: { params: Id },
  }, async (req, reply) => {
    const id = (req.params as { id: number }).id;
    const s = store.get(id);
    if (!s) return reply.code(404).send({ error: "unknown session" });
    if (!s.indexed) return reply.code(409).send({ error: "session being converted: try again in a moment" });
    const dir = await mkdtemp(join(tmpdir(), "sockpit-export-"));
    const file = join(dir, "session.db");
    try {
      store.exportSession(id, file);
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
    // An exported session is kept: the file handed to an AI must stay comparable to the original.
    if (!s.kept && store.keep(id)) announce();
    const stream = createReadStream(file);
    const cleanup = () => void rm(dir, { recursive: true, force: true });
    stream.on("close", cleanup);
    return reply
      .type("application/vnd.sqlite3")
      .header("content-disposition", `attachment; filename="${exportName(s)}"`)
      .send(stream);
  });

  /** Freezes the last seconds of the black box into a session; undefined if it is empty. */
  const freezeNow = (seconds: number, name: string, origin: SessionOrigin) => {
    const now = Date.now();
    const from = now - Math.min(seconds * 1000, blackBoxMs);
    const first = blackBox.slice(head).find((s) => s.at >= from);
    if (!first) return undefined;
    const s = store.create(name, "freeze", first.at, null, null, origin);
    copyBlackBox(s.id, from);
    store.finish(s.id, now);
    pruneSessions();
    announce();
    return store.get(s.id);
  };

  app.post("/api/sessions/freeze", {
    schema: { querystring: Type.Object({ name: Name, seconds: Type.Optional(Type.Integer({ minimum: 1 })) }) },
  }, async (req, reply) => {
    const q = req.query as { name?: string; seconds?: number };
    const s = freezeNow(q.seconds ?? Infinity, q.name ?? "", "user");
    if (!s) return reply.code(409).send({ error: "black box empty" });
    return s;
  });

  app.post("/api/sessions/record", { schema: { querystring: Type.Object({ name: Name }) } }, async (req) => {
    const now = Date.now();
    const s = store.create((req.query as { name?: string }).name ?? "", "manual", now, now + maxRecordMs);
    active.set(s.id, { until: now + maxRecordMs, kind: "manual", startedAt: now });
    askSnapshots();
    announce();
    return s;
  });

  app.post("/api/sessions/:id/stop", { schema: { params: Id } }, async (req, reply) => {
    const id = (req.params as { id: number }).id;
    if (!active.has(id)) return reply.code(409).send({ error: "no recording in progress for this session" });
    finish(id, Date.now());
    return store.get(id);
  });

  app.patch("/api/sessions/:id", {
    schema: {
      params: Id,
      body: Type.Object({ kept: Type.Optional(Type.Boolean()), name: Type.Optional(Type.String({ maxLength: 120 })) }, { additionalProperties: false }),
    },
  }, async (req, reply) => {
    const id = (req.params as { id: number }).id;
    const body = req.body as { kept?: boolean; name?: string };
    if (!store.get(id)) return reply.code(404).send({ error: "unknown session" });
    if (body.kept !== undefined) store.keep(id, body.kept);
    if (body.name !== undefined) store.rename(id, body.name.trim());
    announce();
    return store.get(id);
  });

  app.delete("/api/sessions/:id", { schema: { params: Id } }, async (req, reply) => {
    const id = (req.params as { id: number }).id;
    active.delete(id);
    if (!store.delete(id)) return reply.code(404).send({ error: "unknown session" });
    announce();
    return { deleted: id };
  });

  /* ----- API for the page ----- */

  app.get("/api/state", async () => ({ t: Date.now(), viewers: sockets.size, blackBoxMs, maxSessions, mcp: mcpInfo, agents: [...agents.values()] }));

  // The whole black box (the page's "5 min" view, asked for on demand), newest events first
  // when it has to be cut.
  app.get("/api/blackbox", async (_req, reply) => {
    const out: Batch[] = [];
    let n = 0;
    for (let i = blackBox.length - 1; i >= head; i--) {
      n += blackBox[i].batch.events.length;
      if (n > MAX_BLACKBOX_EVENTS) break;
      out.push(blackBox[i].batch);
    }
    return reply.type("application/json").send(JSON.stringify({ t: Date.now(), blackBoxMs, batches: out.reverse() }));
  });

  app.post("/api/trigger", {
    schema: { querystring: Type.Object({ reason: Type.Optional(Type.String({ maxLength: MAX_REASON_LENGTH })) }) },
  }, async (req) => {
    const reason = (req.query as { reason?: string }).reason || "page button";
    for (const id of agents.keys()) pendingTrigger.set(id, reason);
    return { agents: agents.size, reason };
  });

  /* ----- MCP server (AI) ----- */

  /** told to the page: is /mcp open, and does it need a token */
  const mcpInfo = { enabled: options.mcp !== false, token: options.mcp !== false && !!options.mcp?.token };

  if (options.mcp !== false) {
    const m = options.mcp ?? {};
    const limits: McpWriteLimits = { maxRecordMs: 120_000, recordingsPerHour: 20, triggersPerHour: 10, ...m.limits };
    /** times of the AI's actions in the last hour */
    const recordings: number[] = [];
    const triggers: number[] = [];
    let aiRecording: number | undefined;
    const quota = (list: number[], max: number, what: string) => {
      const now = Date.now();
      while (list.length && list[0] < now - 3600_000) list.shift();
      if (list.length >= max) {
        throw new QueryError(`limit reached: ${max} ${what} per hour for an AI; next one possible at ${new Date(list[0] + 3600_000).toISOString()}`);
      }
      list.push(now);
      return max - list.length;
    };
    const write: McpWriteActions | undefined = m.write ? {
      record(name, ms) {
        if (aiRecording !== undefined && active.has(aiRecording)) throw new QueryError(`a recording started by an AI is already in progress (session ${aiRecording}): stop_recording first`);
        const left = quota(recordings, limits.recordingsPerHour, "recordings");
        const now = Date.now();
        const until = now + Math.min(ms, limits.maxRecordMs);
        const s = store.create(name, "manual", now, until, null, "mcp");
        active.set(s.id, { until, kind: "manual", startedAt: now });
        askSnapshots();
        aiRecording = s.id;
        announce();
        return { session: s, ends_at: new Date(until).toISOString(), recordings_left_this_hour: left };
      },
      stop() {
        if (aiRecording === undefined || !active.has(aiRecording)) throw new QueryError("no recording started by an AI is in progress");
        const id = aiRecording;
        aiRecording = undefined;
        finish(id, Date.now());
        return { session: store.get(id), next: "session_summary to read it" };
      },
      freeze(seconds, name) {
        const left = quota(recordings, limits.recordingsPerHour, "recordings");
        const s = freezeNow(seconds, name, "mcp");
        if (!s) {
          recordings.pop();
          throw new QueryError("black box empty: no batch received from the module in the last minutes");
        }
        return { session: s, recordings_left_this_hour: left };
      },
      trigger(reason) {
        if (agents.size === 0) throw new QueryError("no module attached to this collector");
        const left = quota(triggers, limits.triggersPerHour, "triggers");
        for (const id of agents.keys()) pendingTrigger.set(id, `AI: ${reason}`.slice(0, MAX_REASON_LENGTH));
        return { agents: agents.size, reason, triggers_left_this_hour: left, next: "a \"trigger\" session appears in list_sessions with the module's next batch" };
      },
    } : undefined;
    registerMcp(app, store, { token: m.token, allowedHosts: m.allowedHosts, write });
  }

  /* ----- Live pages ----- */

  await app.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 } });
  app.get("/live", { websocket: true }, (socket) => {
    const live = socket as unknown as LiveSocket;
    live.skipped = 0;
    sockets.add(live);
    const hello: LiveMessage = {
      type: "hello", t: Date.now(), agents: [...agents.values()], history: history(Date.now()), blackBoxMs, sessions: store.list(), storage: store.storage(),
      maxSessions, mcp: mcpInfo,
    };
    live.send(JSON.stringify(hello));
    live.on("close", () => sockets.delete(live));
    live.on("error", () => sockets.delete(live));
  });

  const pump = setInterval(() => {
    if (outbox.length === 0 || sockets.size === 0) {
      outbox = [];
      return;
    }
    const msg: LiveMessage = { type: "batches", t: Date.now(), batches: outbox };
    outbox = [];
    const text = JSON.stringify(msg);
    for (const s of sockets) {
      // Page too slow: skip this group of batches rather than pile them up in memory.
      if (s.bufferedAmount > maxPending) {
        s.skipped += msg.batches.length;
        continue;
      }
      if (s.skipped > 0) {
        s.send(JSON.stringify({ type: "lag", t: Date.now(), skipped: s.skipped } satisfies LiveMessage));
        s.skipped = 0;
      }
      s.send(text);
    }
  }, liveIntervalMs);
  pump.unref();

  /* ----- Page ----- */

  if (options.webRoot && existsSync(options.webRoot)) {
    await app.register(fastifyStatic, { root: options.webRoot, prefix: "/" });
  }

  await app.ready();

  return {
    app,
    viewers: () => sockets.size,
    stats: () => ({ agents: [...agents.values()], stored: blackBox.length - head, storedEvents, viewers: sockets.size, rejected }),
    sessions: store,
    auth,
    async close() {
      clearInterval(pump);
      clearInterval(sessionTimer);
      clearInterval(pruneTimer);
      if (backfillTimer) clearTimeout(backfillTimer);
      const now = Date.now();
      for (const [id, r] of active) {
        try {
          store.finish(id, Math.min(now, r.until));
        } catch (err) {
          app.log.error(err, "ending a session on shutdown");
        }
      }
      for (const s of sockets) s.close();
      await app.close();
      store.close();
    },
  };
}

interface LiveSocket {
  bufferedAmount: number;
  skipped: number;
  send(data: string): void;
  close(): void;
  on(event: "close" | "error", fn: () => void): void;
}

/** Exported file name: sockpit-2026-12-01T14-02-03-reason.db (ASCII only). */
export function exportName(s: SessionInfo): string {
  const date = new Date(s.startedAt).toISOString().slice(0, 19).replace(/:/g, "-");
  const what = (s.name || s.reason || s.kind).normalize("NFD").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).toLowerCase();
  return `sockpit-${date}${what ? `-${what}` : ""}.db`;
}
