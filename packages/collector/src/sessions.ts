/**
 * Recorded sessions, in SQLite (node:sqlite, no dependency).
 *
 * Three ways to record:
 * - "freeze": copy all or part of the black box (the last minutes);
 * - "record": from now on, until stopped (10 minutes at most);
 * - "trigger": a `trigger` event from the module (error, call from the game, anomaly, button)
 *   records the 30 s before and the 30 s after.
 *
 * Each batch's events are stored one row per event (`events`), along with counters,
 * snapshots and agents; `batches` keeps one row per received batch (idle, losses). Raw batches are
 * not kept: replay in the page rebuilds them (`replay`). At the
 * end of a session: group memberships, players and summary (`derive.ts`). The file
 * describes itself (`schema.ts`): it can be handed as is to an AI.
 */

import { rmSync, statSync } from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Batch, ObsEvent } from "@sockpit/protocol";
import { ADDED_COLUMNS, COLUMNS, DDL, DROPPED_INDEXES, META, README, SCHEMA_VERSION, VIEWS } from "./schema.js";
import { Aggregate, deriveSession } from "./derive.js";

export type SessionKind = "freeze" | "manual" | "trigger";
/** who started the session: the page or the API, the module (trigger), an AI (MCP) */
export type SessionOrigin = "user" | "trigger" | "mcp";

export interface SessionInfo {
  id: number;
  name: string;
  kind: SessionKind;
  origin: SessionOrigin;
  /** trigger reason (`source: reason`), for a "trigger" session */
  reason: string | null;
  /** start time covered (ms) */
  startedAt: number;
  /** actual end; null while the recording continues */
  endedAt: number | null;
  /** planned end (automatic stop) */
  until: number | null;
  batches: number;
  events: number;
  /** false: old session whose events are still being stored */
  indexed: boolean;
  /**
   * Space taken in the file (bytes), estimated: the file's used space split between
   * sessions according to their number of events (events and indexes make up most of it).
   */
  bytes: number;
  /**
   * Occurrences of the triggers this session recorded, later repeats included (0: none): an
   * error that keeps coming back is recorded once and counted (`trigger_groups`).
   */
  occurrences: number;
  /** first and last of those occurrences (ms, received by the collector); null if none */
  firstTriggerAt: number | null;
  lastTriggerAt: number | null;
  /** kept: never removed by retention (set by hand, or by exporting it) */
  kept: boolean;
  /** activity over the session, PROFILE_SLICES values scaled 0–1; absent while it runs */
  profile?: number[];
  /** players and groups seen (from the summary); absent while it runs */
  players?: number;
  groups?: number;
}

/** Number of slices of a session's activity curve. */
export const PROFILE_SLICES = 40;

/** An error already recorded: its session and its last occurrence. */
export interface TriggerGroup {
  sessionId: number;
  lastAt: number;
  occurrences: number;
}

/** Size of the sessions file. */
export interface StorageInfo {
  /** SQLite file and its journal (WAL), in bytes */
  fileBytes: number;
  /** free space in the file (deleted sessions), reused by the next ones */
  freeBytes: number;
}

interface Row {
  id: number; name: string; kind: SessionKind; origin: SessionOrigin; reason: string | null;
  started_at: number; ended_at: number | null; until: number | null; batches: number; events: number; indexed: number;
  occurrences: number | null; first_trigger_at: number | null; last_trigger_at: number | null;
  kept: number; profile: string | null; players: number | null; groups: number | null;
}

const toInfo = (r: Row, bytesPerEvent: number): SessionInfo => ({
  id: r.id, name: r.name, kind: r.kind, origin: r.origin, reason: r.reason, startedAt: r.started_at, endedAt: r.ended_at,
  until: r.until, batches: r.batches, events: r.events, indexed: r.indexed === 1, bytes: Math.round(r.events * bytesPerEvent),
  occurrences: r.occurrences ?? 0, firstTriggerAt: r.first_trigger_at, lastTriggerAt: r.last_trigger_at,
  kept: r.kept === 1,
  ...(r.profile ? { profile: JSON.parse(r.profile) as number[] } : {}),
  ...(r.players !== null ? { players: r.players } : {}),
  ...(r.groups !== null ? { groups: r.groups } : {}),
});

const SESSION_COLUMNS = `id, name, kind, origin, reason, started_at, ended_at, until, batches, events, indexed, kept, profile,
  json_extract(summary, '$.clients') AS players, json_extract(summary, '$.groups') AS groups,
  (SELECT sum(occurrences) FROM trigger_groups g WHERE g.session_id = sessions.id) AS occurrences,
  (SELECT min(first_at) FROM trigger_groups g WHERE g.session_id = sessions.id) AS first_trigger_at,
  (SELECT max(last_at) FROM trigger_groups g WHERE g.session_id = sessions.id) AS last_trigger_at`;

export class SessionStore {
  readonly db: DatabaseSync;
  private readonly st: Record<string, StatementSync>;
  /** transaction opened by writing batches, committed at the latest after `commitMs` */
  private open = false;
  /** file from a previous version: `batches.body` (raw batches) still exists, while converting */
  private hasBody: boolean;
  /** totals of the sessions created since startup, kept up to date with each batch */
  private readonly aggregates = new Map<number, Aggregate>();
  private commitTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * `path`: SQLite file, or ":memory:" (tests). Batches are committed in groups, at the
   * latest after `commitMs` (one commit per batch cost twice as much: the per-client and per-type
   * indexes are rewritten on each commit); a hard stop loses at most that delay.
   */
  constructor(readonly path: string, private readonly commitMs = 1_000) {
    this.db = new DatabaseSync(path);
    // 64 MB cache: index pages stay in memory during a long recording.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA cache_size = -65536;");
    migrate(this.db);
    this.hasBody = hasColumn(this.db, "batches", "body");
    this.st = {
      create: this.db.prepare("INSERT INTO sessions (name, kind, reason, started_at, until, origin) VALUES (?, ?, ?, ?, ?, ?)"),
      append: this.db.prepare(this.hasBody
        ? "INSERT INTO batches (session_id, at, agent, seq, events, mode, dropped, body) VALUES (?, ?, ?, ?, ?, ?, ?, '')"
        : "INSERT INTO batches (session_id, at, agent, seq, events, mode, dropped) VALUES (?, ?, ?, ?, ?, ?, ?)"),
      count: this.db.prepare("UPDATE sessions SET batches = batches + 1, events = events + ? WHERE id = ?"),
      event: this.db.prepare(insertEvents(1)),
      events: this.db.prepare(insertEvents(EVENTS_PER_INSERT)),
      counter: this.db.prepare("INSERT INTO counters (session_id, agent, t_from, t_to, dir, ev, n, bytes, deliveries) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"),
      window: this.db.prepare(`INSERT INTO agent_windows (session_id, agent, t_from, t_to, mode, players, groups, cpu, shed, wire_delayed,
        wire_max_wait_ms, wire_unsent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      snapshot: this.db.prepare("INSERT INTO snapshots (session_id, agent, t, body) VALUES (?, ?, ?, ?)"),
      agent: this.db.prepare(`INSERT INTO session_agents (session_id, agent, host, pid, lib, first_t, last_t, batches, events, dropped, watch_batches)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, 1, ?7, ?8, ?9)
        ON CONFLICT (session_id, agent) DO UPDATE SET last_t = max(last_t, ?6), first_t = min(first_t, ?6), batches = batches + 1,
          events = events + ?7, dropped = dropped + ?8, watch_batches = watch_batches + ?9`),
      finish: this.db.prepare("UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL"),
      start: this.db.prepare("UPDATE sessions SET started_at = ? WHERE id = ?"),
      get: this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`),
      list: this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions ORDER BY id DESC`),
      open: this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE ended_at IS NULL`),
      delete: this.db.prepare("DELETE FROM sessions WHERE id = ?"),
      totalEvents: this.db.prepare("SELECT coalesce(sum(events), 0) AS n FROM sessions"),
      pages: this.db.prepare("SELECT (SELECT page_count FROM pragma_page_count()) AS pages, (SELECT freelist_count FROM pragma_freelist_count()) AS free, (SELECT page_size FROM pragma_page_size()) AS size"),
      old: this.db.prepare("SELECT id FROM sessions WHERE ended_at IS NOT NULL AND ended_at < ? AND kept = 0"),
      finished: this.db.prepare("SELECT count(*) AS n FROM sessions WHERE ended_at IS NOT NULL"),
      oldestUnkept: this.db.prepare("SELECT id FROM sessions WHERE ended_at IS NOT NULL AND kept = 0 ORDER BY id LIMIT ?"),
      keep: this.db.prepare("UPDATE sessions SET kept = ? WHERE id = ?"),
      rename: this.db.prepare("UPDATE sessions SET name = ? WHERE id = ?"),
      // Times are bound as REAL by node:sqlite: the slice number is cast back to an integer.
      slices: this.db.prepare("SELECT min(?3 - 1, CAST((t - ?1) * ?3 / ?2 AS INTEGER)) AS slice, count(*) AS n FROM events WHERE session_id = ?4 GROUP BY slice"),
      setProfile: this.db.prepare("UPDATE sessions SET profile = ? WHERE id = ?"),
      unprofiled: this.db.prepare("SELECT id FROM sessions WHERE ended_at IS NOT NULL AND indexed = 1 AND profile IS NULL"),
      setSummary: this.db.prepare("UPDATE sessions SET summary = ?, derived = 1 WHERE id = ?"),
      getSummary: this.db.prepare("SELECT summary FROM sessions WHERE id = ?"),
      pending: this.db.prepare("SELECT id, indexed_upto FROM sessions WHERE indexed = 0 ORDER BY id LIMIT 1"),
      pendingBatches: this.db.prepare(this.hasBody ? "SELECT rowid, at, body FROM batches WHERE session_id = ? AND rowid > ? ORDER BY rowid LIMIT ?" : "SELECT 1 WHERE 0"),
      progress: this.db.prepare("UPDATE sessions SET indexed_upto = ? WHERE id = ?"),
      fillBatch: this.db.prepare("UPDATE batches SET mode = ?, dropped = ? WHERE rowid = ?"),
      indexedDone: this.db.prepare("UPDATE sessions SET indexed = 1 WHERE id = ?"),
      underived: this.db.prepare("SELECT id FROM sessions WHERE ended_at IS NOT NULL AND indexed = 1 AND derived = 0"),
      group: this.db.prepare("SELECT session_id, last_at, occurrences FROM trigger_groups WHERE fingerprint = ? ORDER BY last_at DESC LIMIT 1"),
      linkGroup: this.db.prepare(`INSERT INTO trigger_groups (fingerprint, session_id, source, reason, first_at, last_at, occurrences) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6)
        ON CONFLICT (fingerprint, session_id) DO UPDATE SET last_at = max(last_at, ?5), occurrences = occurrences + ?6`),
      countGroup: this.db.prepare("UPDATE trigger_groups SET last_at = max(last_at, ?), occurrences = occurrences + ? WHERE fingerprint = ? AND session_id = ?"),
      groups: this.db.prepare("SELECT source, reason, occurrences, first_at, last_at FROM trigger_groups WHERE session_id = ? ORDER BY first_at"),
    };
    // Sessions left open when the collector last stopped: closed at their last batch.
    for (const r of this.st.open.all() as unknown as Row[]) this.finish(r.id, r.until ?? r.started_at);
    // Sessions finished without a summary (hard stop during the computation).
    for (const r of this.st.underived.all() as { id: number }[]) this.derive(r.id);
    // Sessions from before the activity curve (schema 3).
    for (const r of this.st.unprofiled.all() as { id: number }[]) this.profile(r.id);
  }

  create(name: string, kind: SessionKind, startedAt: number, until: number | null, reason: string | null = null, origin?: SessionOrigin): SessionInfo {
    this.commit();
    const r = this.st.create.run(name, kind, reason, startedAt, until, origin ?? (kind === "trigger" ? "trigger" : "user"));
    const id = Number(r.lastInsertRowid);
    this.aggregates.set(id, new Aggregate());
    return this.get(id)!;
  }

  /** Most recent session that recorded this trigger (`triggerFingerprint`), if it still exists. */
  triggerGroup(fingerprint: string): TriggerGroup | undefined {
    const r = this.st.group.get(fingerprint) as { session_id: number; last_at: number; occurrences: number } | undefined;
    return r && { sessionId: r.session_id, lastAt: r.last_at, occurrences: r.occurrences };
  }

  /** A trigger recorded by `sessionId` (started it, or merged into it): `n` occurrences at `at`. */
  linkTrigger(fingerprint: string, sessionId: number, source: string, reason: string, at: number, n: number) {
    this.grouped(() => this.st.linkGroup.run(fingerprint, sessionId, source, reason, at, n));
  }

  /** A repeat of a trigger already recorded: counted only. */
  countTrigger(fingerprint: string, sessionId: number, at: number, n: number) {
    this.grouped(() => this.st.countGroup.run(at, n, fingerprint, sessionId));
  }

  /** Triggers recorded by a session and their occurrences (later repeats included). */
  triggerGroups(id: number): { source: string; reason: string; occurrences: number; first: string; last: string }[] {
    return (this.st.groups.all(id) as { source: string; reason: string; occurrences: number; first_at: number; last_at: number }[])
      .map((g) => ({ source: g.source, reason: g.reason, occurrences: g.occurrences, first: new Date(g.first_at).toISOString(), last: new Date(g.last_at).toISOString() }));
  }

  /** One batch: kept as is and stored (events, counters, snapshot). */
  append(id: number, batch: Batch, at: number) {
    this.grouped(() => this.appendOne(id, batch, at));
  }

  /** Several batches at once (black box copy). */
  appendMany(id: number, items: { batch: Batch; at: number }[]) {
    this.grouped(() => {
      for (const { batch, at } of items) this.appendOne(id, batch, at);
    });
  }

  /** Write in the grouped transaction (opened when needed, committed by a timer). */
  private grouped(fn: () => void) {
    if (!this.open) {
      this.db.exec("BEGIN");
      this.open = true;
      this.commitTimer = setTimeout(() => this.commit(), this.commitMs);
      this.commitTimer.unref();
    }
    try {
      fn();
    } catch (err) {
      // Failure: everything not yet committed is lost, rather than half written.
      this.open = false;
      clearTimeout(this.commitTimer);
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Commits pending batches (before any other write, a read through another file, or a shutdown). */
  commit() {
    if (!this.open) return;
    clearTimeout(this.commitTimer);
    this.open = false;
    this.db.exec("COMMIT");
  }

  private appendOne(id: number, batch: Batch, at: number) {
    this.st.append.run(id, at, batch.agent.id, batch.seq, batch.events.length, batch.mode, batch.dropped);
    this.st.count.run(batch.events.length, id);
    this.index(id, batch);
  }

  /** Stores a batch's events, counters, snapshot and agent. */
  private index(id: number, batch: Batch) {
    const agent = batch.agent.id;
    this.st.agent.run(id, agent, batch.agent.host, batch.agent.pid, batch.agent.lib, batch.t, batch.events.length, batch.dropped, batch.mode === "watch" ? 1 : 0);
    // In chunks of rows: one call per event cost the collector twice as much.
    const events = batch.events;
    let i = 0;
    for (; i + EVENTS_PER_INSERT <= events.length; i += EVENTS_PER_INSERT) {
      const params: Param[] = [];
      for (let j = i; j < i + EVENTS_PER_INSERT; j++) params.push(id, ...eventRow(agent, events[j]));
      this.st.events.run(...params);
    }
    for (; i < events.length; i++) this.st.event.run(id, ...eventRow(agent, events[i]));
    const agg = this.aggregates.get(id);
    if (agg) for (const e of events) agg.add(aggregateRow(agent, e));
    if (batch.snapshot) this.st.snapshot.run(id, agent, batch.snapshot.t, JSON.stringify(batch.snapshot));
    const c = batch.counters;
    if (c) {
      for (const t of c.types) this.st.counter.run(id, agent, c.from, c.to, t.dir, t.ev, t.n, t.bytes, t.deliveries);
      this.st.window.run(id, agent, c.from, c.to, batch.mode, c.players, c.groups, c.load?.cpu ?? null,
        c.load?.shed?.length ? JSON.stringify(c.load.shed) : null, c.wire?.delayed ?? null, c.wire?.maxWaitMs ?? null, c.wire?.unsent ?? null);
    }
  }

  private transaction(fn: () => void) {
    this.commit();
    this.db.exec("BEGIN");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Start actually covered (first copied event), known after the copy. */
  setStart(id: number, startedAt: number) {
    this.commit();
    this.st.start.run(startedAt, id);
  }

  /** End of the session: memberships, players and summary computed. */
  finish(id: number, endedAt: number) {
    this.commit();
    if (this.st.finish.run(endedAt, id).changes === 0) return;
    const s = this.get(id);
    if (s?.indexed) this.derive(id);
  }

  /** Computes (or recomputes) a session's memberships, players and summary. */
  derive(id: number) {
    const s = this.get(id);
    if (!s) return;
    const agg = this.aggregates.get(id);
    this.transaction(() => {
      this.st.setSummary.run(JSON.stringify(deriveSession(this.db, id, agg)), id);
    });
    this.aggregates.delete(id);
    this.profile(id);
  }

  /** Summary: the one computed at the end, or computed now for a session in progress. */
  summary(id: number): Record<string, unknown> | undefined {
    const sum = this.storedSummary(id);
    if (!sum || !this.get(id)?.occurrences) return sum;
    // Repeats keep being counted after the end of the session: added on each read, not frozen.
    const groups = this.triggerGroups(id);
    const repeated = groups.filter((g) => g.occurrences > 1);
    const notes = Array.isArray(sum.notes) ? [...sum.notes as string[]] : [];
    for (const g of repeated) {
      notes.unshift(`${g.source} — ${g.reason}: happened ${g.occurrences} times between ${g.first} and ${g.last}, recorded once (repeats only counted)`);
    }
    return { ...sum, trigger_groups: groups, notes };
  }

  private storedSummary(id: number): Record<string, unknown> | undefined {
    const s = this.get(id);
    if (!s) return undefined;
    if (s.endedAt === null) {
      // Session in progress: memberships and players up to date, without freezing the summary.
      let sum: Record<string, unknown> = {};
      this.transaction(() => {
        sum = deriveSession(this.db, id, this.aggregates.get(id));
      });
      return sum;
    }
    const r = this.st.getSummary.get(id) as { summary: string | null } | undefined;
    if (r?.summary) return JSON.parse(r.summary) as Record<string, unknown>;
    if (!s.indexed) return { session: { id }, notes: ["session being converted (file from a previous version): try again in a moment"] };
    this.derive(id);
    return this.storedSummary(id);
  }

  /**
   * Conversion of sessions from a previous version (batches only): stores at most `maxBatches`
   * batches. Returns false when there is nothing left to convert.
   */
  backfillStep(maxBatches = 40): boolean {
    const p = this.st.pending.get() as { id: number; indexed_upto: number } | undefined;
    if (!p) {
      // Everything is converted: the old file's raw batches are no longer needed, space given back to the disk.
      if (this.hasBody) {
        this.commit();
        this.db.exec("ALTER TABLE batches DROP COLUMN body");
        this.db.exec("VACUUM");
        this.hasBody = false;
        this.st.append = this.db.prepare("INSERT INTO batches (session_id, at, agent, seq, events, mode, dropped) VALUES (?, ?, ?, ?, ?, ?, ?)");
      }
      return false;
    }
    const rows = this.st.pendingBatches.all(p.id, p.indexed_upto, maxBatches) as { rowid: number; at: number; body: string }[];
    this.transaction(() => {
      for (const r of rows) {
        const batch = JSON.parse(r.body) as Batch;
        this.index(p.id, batch);
        this.st.fillBatch.run(batch.mode, batch.dropped, r.rowid);
      }
      if (rows.length) this.st.progress.run(rows[rows.length - 1].rowid, p.id);
      if (rows.length < maxBatches) this.st.indexedDone.run(p.id);
    });
    if (rows.length < maxBatches) {
      const s = this.get(p.id);
      if (s?.endedAt !== null) this.derive(p.id);
    }
    return true;
  }

  get(id: number): SessionInfo | undefined {
    const r = this.st.get.get(id) as unknown as Row | undefined;
    return r ? toInfo(r, this.bytesPerEvent()) : undefined;
  }

  list(): SessionInfo[] {
    const per = this.bytesPerEvent();
    return (this.st.list.all() as unknown as Row[]).map((r) => toInfo(r, per));
  }

  /** File size, free space included (the file doesn't shrink when a session is deleted). */
  storage(): StorageInfo {
    const p = this.st.pages.get() as { pages: number; free: number; size: number };
    let wal = 0;
    if (this.path !== ":memory:") {
      try {
        wal = statSync(`${this.path}-wal`).size;
      } catch {
        // no journal
      }
    }
    return { fileBytes: p.pages * p.size + wal, freeBytes: p.free * p.size };
  }

  /** Used file space per recorded event (to estimate the size of each session). */
  private bytesPerEvent(): number {
    const p = this.st.pages.get() as { pages: number; free: number; size: number };
    const n = (this.st.totalEvents.get() as { n: number }).n;
    return n > 0 ? ((p.pages - p.free) * p.size) / n : 0;
  }

  /**
   * Format v1 batches rebuilt for replay in the page: per agent, 100 ms slices
   * (like the module), with snapshots, counters and lost events. The events are
   * exactly those received; only how they are split into batches differs.
   */
  replay(id: number): Batch[] {
    this.commit();
    const agents = new Map((this.db.prepare("SELECT agent, host, pid, lib FROM session_agents WHERE session_id = ?").all(id) as
      { agent: string; host: string; pid: number; lib: string }[]).map((a) => [a.agent, { id: a.agent, host: a.host, pid: a.pid, lib: a.lib }]));
    /** batches per agent and per 100 ms slice */
    const slices = new Map<string, Batch>();
    const slice = (agent: string, t: number): Batch => {
      const at = Math.floor(t / 100) * 100 + 100;
      const k = `${agent}\u0000${at}`;
      let b = slices.get(k);
      if (!b) {
        const info = agents.get(agent) ?? { id: agent, host: "?", pid: 0, lib: "?" };
        slices.set(k, b = { v: 1, agent: info, seq: 0, t: at, mode: "detail", dropped: 0, events: [] });
      }
      return b;
    };
    const scan = this.db.prepare(`SELECT t, agent, kind, ns, sid, ev, bytes, msg_id, cause, sender, targets, excluded, recipients, group_name,
      wait_ms, packets, unsent, reason, trigger_source, label FROM events WHERE session_id = ? ORDER BY t, id`);
    const arrays = typeof (scan as { setReturnArrays?: unknown }).setReturnArrays === "function";
    if (arrays) (scan as unknown as { setReturnArrays(on: boolean): void }).setReturnArrays(true);
    // Events in order: each agent's current batch is used until the slice changes.
    const current = new Map<string, Batch>();
    for (const raw of scan.iterate(id) as Iterable<unknown>) {
      const r = (arrays ? raw : Object.values(raw as object)) as Param[];
      const agent = r[1] as string;
      const t = r[0] as number;
      let b = current.get(agent);
      if (!b || t >= b.t || t < b.t - 100) current.set(agent, b = slice(agent, t));
      b.events.push(eventFromRow(r));
    }
    for (const r of this.db.prepare("SELECT agent, t, body FROM snapshots WHERE session_id = ?").all(id) as { agent: string; t: number; body: string }[]) {
      slice(r.agent, r.t).snapshot = JSON.parse(r.body) as Batch["snapshot"];
    }
    const types = this.db.prepare("SELECT dir, ev, n, bytes, deliveries FROM counters WHERE session_id = ? AND agent = ? AND t_from = ?");
    for (const w of this.db.prepare("SELECT agent, t_from, t_to, mode, players, groups, cpu, shed, wire_delayed, wire_max_wait_ms, wire_unsent FROM agent_windows WHERE session_id = ?").all(id) as {
      agent: string; t_from: number; t_to: number; mode: Batch["mode"]; players: number; groups: number; cpu: number | null; shed: string | null;
      wire_delayed: number | null; wire_max_wait_ms: number | null; wire_unsent: number | null;
    }[]) {
      const b = slice(w.agent, w.t_to);
      b.mode = w.mode;
      b.counters = {
        from: w.t_from, to: w.t_to, players: w.players, groups: w.groups,
        types: (types.all(id, w.agent, w.t_from) as object[]).map((r) => ({ ...r })) as NonNullable<Batch["counters"]>["types"],
        ...(w.wire_delayed !== null ? { wire: { delayed: w.wire_delayed, maxWaitMs: w.wire_max_wait_ms ?? 0, unsent: w.wire_unsent ?? 0 } } : {}),
        ...(w.cpu !== null ? { load: { cpu: w.cpu, ...(w.shed ? { shed: JSON.parse(w.shed) as ("cause" | "wire")[] } : {}) } } : {}),
      };
    }
    for (const r of this.db.prepare("SELECT agent, at, sum(dropped) AS dropped FROM batches WHERE session_id = ? AND dropped > 0 GROUP BY agent, at").all(id) as { agent: string; at: number; dropped: number }[]) {
      slice(r.agent, r.at).dropped += r.dropped;
    }
    const out = [...slices.values()].sort((a, b) => a.t - b.t);
    const seq = new Map<string, number>();
    for (const b of out) {
      const n = seq.get(b.agent.id) ?? 0;
      b.seq = n;
      seq.set(b.agent.id, n + 1);
    }
    return out;
  }

  delete(id: number): boolean {
    this.commit();
    this.aggregates.delete(id);
    return this.st.delete.run(id).changes > 0;
  }

  /**
   * Retention: deletes sessions finished before `before`, then, beyond `maxSessions` finished
   * sessions, the oldest ones. Kept sessions are never deleted (they still count in the total).
   */
  prune(before: number, maxSessions: number): number {
    let n = 0;
    for (const r of this.st.old.all(before) as { id: number }[]) if (this.delete(r.id)) n++;
    const extra = (this.st.finished.get() as { n: number }).n - maxSessions;
    if (extra > 0) for (const r of this.st.oldestUnkept.all(extra) as { id: number }[]) if (this.delete(r.id)) n++;
    return n;
  }

  /** Keeps a session out of retention (or lets it go). */
  keep(id: number, kept = true): boolean {
    this.commit();
    return this.st.keep.run(kept ? 1 : 0, id).changes > 0;
  }

  /** Renames a session (empty: the page shows its reason or kind). */
  rename(id: number, name: string): boolean {
    this.commit();
    return this.st.rename.run(name, id).changes > 0;
  }

  /** Activity curve: messages per slice of the session, scaled 0–1, stored with it. */
  profile(id: number): number[] | undefined {
    const s = this.get(id);
    if (!s || s.endedAt === null || !s.indexed) return undefined;
    const span = Math.max(1, s.endedAt - s.startedAt);
    const counts = new Array<number>(PROFILE_SLICES).fill(0);
    for (const r of this.st.slices.all(s.startedAt, span, PROFILE_SLICES, id) as { slice: number; n: number }[]) {
      const i = Math.floor(r.slice);
      if (i >= 0 && i < PROFILE_SLICES) counts[i] += r.n;
    }
    const max = Math.max(1, ...counts);
    const profile = counts.map((n) => Math.round((n / max) * 100) / 100);
    this.st.setProfile.run(JSON.stringify(profile), id);
    return profile;
  }

  /** Standalone SQLite file with a single session (for an AI): same tables, indexes and views, description included. */
  exportSession(id: number, target: string) {
    const s = this.get(id);
    if (!s) throw new Error("unknown session");
    if (s.endedAt !== null && s.indexed) this.summary(id); // summary present
    this.commit();
    // In-memory database (tests): copied to a file first so it can be attached.
    let source = this.path;
    if (source === ":memory:") {
      source = `${target}.source`;
      this.db.prepare("VACUUM INTO ?").run(source);
    }
    const out = new DatabaseSync(target);
    try {
      out.exec("PRAGMA journal_mode = DELETE; PRAGMA foreign_keys = OFF;");
      migrate(out);
      out.prepare("ATTACH DATABASE ? AS src").run(source);
      const tables = ["sessions", "events", "counters", "agent_windows", "session_agents", "snapshots", "clients", "memberships", "batches", "trigger_groups"];
      out.exec("BEGIN");
      for (const t of tables) {
        const cols = (out.prepare(`SELECT name FROM pragma_table_xinfo('${t}') WHERE hidden = 0`).all() as { name: string }[]).map((c) => c.name).join(", ");
        out.prepare(`INSERT INTO main.${t} (${cols}) SELECT ${cols} FROM src.${t} WHERE ${t === "sessions" ? "id" : "session_id"} = ?`).run(id);
      }
      if (s.endedAt === null) {
        // Session in progress: summary as of now.
        out.prepare("UPDATE sessions SET summary = ? WHERE id = ?").run(JSON.stringify(this.summary(id)), id);
      }
      out.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('exported_at', ?), ('exported_session', ?)")
        .run(new Date().toISOString(), String(id));
      out.exec("COMMIT");
      out.exec("DETACH DATABASE src");
    } finally {
      out.close();
      if (source !== this.path) rmSync(source, { force: true });
    }
  }

  close() {
    this.commit();
    this.db.close();
  }
}

/** Creates or updates a file's schema, and its description. */
function migrate(db: DatabaseSync) {
  for (const i of DROPPED_INDEXES) db.exec(`DROP INDEX IF EXISTS ${i}`);
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  const hadSessions = (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get() as { n: number }).n > 0;
  db.exec(DDL);
  for (const c of ADDED_COLUMNS) {
    if (!hasColumn(db, c.table, c.column)) db.exec(`ALTER TABLE ${c.table} ADD COLUMN ${c.ddl}`);
  }
  if (hadSessions && version < 2) {
    // File from a previous version: its sessions only have batches, to be stored in the background.
    db.exec("UPDATE sessions SET indexed = 0, indexed_upto = 0, derived = 0");
  }
  db.exec(VIEWS);
  db.exec("DELETE FROM sockpit_readme; DELETE FROM sockpit_columns;");
  db.prepare("INSERT INTO sockpit_readme (text) VALUES (?)").run(README);
  const col = db.prepare("INSERT INTO sockpit_columns (table_name, column_name, description, unit) VALUES (?, ?, ?, ?)");
  for (const [t, c, d, u] of COLUMNS) col.run(t, c, d, u ?? null);
  const meta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
  for (const [k, v] of Object.entries(META())) meta.run(k, v);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

type Param = string | number | null;

/** Rows per INSERT statement (21 columns each: below the 32,766-parameter limit). */
const EVENTS_PER_INSERT = 64;

const insertEvents = (rows: number) => `INSERT INTO events (session_id, t, agent, kind, ns, sid, ev, bytes, msg_id, cause, sender, targets, excluded,
  recipients, group_name, wait_ms, packets, unsent, reason, trigger_source, label) VALUES ${Array(rows).fill(`(${Array(21).fill("?").join(", ")})`).join(", ")}`;

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`SELECT count(*) AS n FROM pragma_table_xinfo('${table}') WHERE name = ?`).get(column) as { n: number }).n > 0;
}

/** The reverse of `eventRow`: the format v1 event stored in a row of `events` (without `session_id`). */
function eventFromRow(r: Param[]): ObsEvent {
  // t, agent, kind, ns, sid, ev, bytes, msg_id, cause, sender, targets, excluded, recipients, group_name,
  // wait_ms, packets, unsent, reason, trigger_source, label
  // Objects built field by field (millions per session: no `...` spread).
  const e: Record<string, unknown> = { k: r[2], t: r[0] };
  switch (r[2]) {
    case "connect": e.ns = r[3]; e.sid = r[4]; if (r[19] !== null) e.label = r[19]; break;
    case "disconnect": e.ns = r[3]; e.sid = r[4]; e.reason = r[17]; if (r[16] !== null) e.unsent = r[16]; break;
    case "join": case "leave": e.ns = r[3]; e.sid = r[4]; e.group = r[13]; if (r[8] !== null) e.cause = r[8]; break;
    case "in": e.ns = r[3]; e.sid = r[4]; if (r[5] !== null) e.ev = r[5]; e.bytes = r[6]; if (r[7] !== null) e.id = r[7]; break;
    case "out": e.ns = r[3]; e.sid = r[4]; if (r[5] !== null) e.ev = r[5]; e.bytes = r[6]; if (r[8] !== null) e.cause = r[8]; break;
    case "bcast":
      e.ns = r[3]; e.from = r[9]; e.groups = JSON.parse(r[10] as string); e.except = JSON.parse(r[11] as string);
      if (r[5] !== null) e.ev = r[5];
      e.bytes = r[6]; e.n = r[12];
      if (r[8] !== null) e.cause = r[8];
      break;
    case "wire": e.ns = r[3]; e.sid = r[4]; e.packets = r[15]; e.waitMs = r[14]; break;
    default: e.source = r[18]; e.reason = r[17]; if (r[12] !== null) e.count = r[12];
  }
  return e as unknown as ObsEvent;
}

/** What a session's totals keep from an event. */
function aggregateRow(agent: string, e: ObsEvent) {
  const r = { t: e.t, agent, kind: e.k as string, ns: null as string | null, sid: null as string | null, ev: null as string | null, bytes: null as number | null,
    recipients: null as number | null, wait_ms: null as number | null, unsent: null as number | null, reason: null as string | null, trigger_source: null as string | null };
  if (e.k !== "trigger") r.ns = e.ns;
  if ("sid" in e) r.sid = e.sid;
  if ("ev" in e) r.ev = e.ev ?? null;
  if ("bytes" in e) r.bytes = e.bytes;
  if (e.k === "bcast") r.recipients = e.n;
  if (e.k === "wire") r.wait_ms = e.waitMs;
  if (e.k === "disconnect") { r.unsent = e.unsent ?? null; r.reason = e.reason; }
  return r;
}

/** A row of `events` (without `session_id`). */
function eventRow(agent: string, e: ObsEvent): Param[] {
  // t, agent, kind, ns, sid, ev, bytes, msg_id, cause, sender, targets, excluded, recipients, group_name,
  // wait_ms, packets, unsent, reason, trigger_source, label
  const r: Param[] = [Math.round(e.t), agent, e.k, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null];
  switch (e.k) {
    case "connect": r[3] = e.ns; r[4] = e.sid; r[19] = e.label ?? null; break;
    case "disconnect": r[3] = e.ns; r[4] = e.sid; r[17] = e.reason; r[16] = e.unsent ?? null; break;
    case "join": case "leave": r[3] = e.ns; r[4] = e.sid; r[13] = e.group; r[8] = e.cause ?? null; break;
    case "in": r[3] = e.ns; r[4] = e.sid; r[5] = e.ev ?? null; r[6] = e.bytes; r[7] = e.id ?? null; break;
    case "out": r[3] = e.ns; r[4] = e.sid; r[5] = e.ev ?? null; r[6] = e.bytes; r[8] = e.cause ?? null; break;
    case "bcast":
      r[3] = e.ns; r[5] = e.ev ?? null; r[6] = e.bytes; r[8] = e.cause ?? null; r[9] = e.from;
      r[10] = JSON.stringify(e.groups); r[11] = JSON.stringify(e.except); r[12] = e.n;
      break;
    case "wire": r[3] = e.ns; r[4] = e.sid; r[15] = e.packets; r[14] = e.waitMs; break;
    // A trigger's count (identical triggers grouped by the module) is stored in `recipients`; the
    // `occurrences` column reads it.
    case "trigger": r[17] = e.reason; r[18] = e.source; r[12] = e.count ?? null; break;
  }
  return r;
}
