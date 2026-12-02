/**
 * Predefined queries on sessions: what an AI (MCP server) or the API can ask.
 * Never SQL from outside: only bounded filters.
 */

import type { DatabaseSync } from "node:sqlite";
import type { SessionStore } from "./sessions.js";

export class QueryError extends Error {}

const iso = (t: number | null | undefined) => (t == null ? null : new Date(t).toISOString());

/** A session: number, or "last" (the most recent). */
export function resolveSession(store: SessionStore, ref: number | string | undefined): number {
  if (ref === undefined || ref === "last" || ref === "") {
    const r = store.db.prepare("SELECT id FROM sessions ORDER BY id DESC LIMIT 1").get() as { id: number } | undefined;
    if (!r) throw new QueryError("no recorded session");
    return r.id;
  }
  const id = Number(ref);
  if (!Number.isInteger(id) || !store.get(id)) throw new QueryError(`unknown session: ${ref}`);
  return id;
}

/**
 * Time: milliseconds since 1970, ISO text, "+12.5" (seconds since the start of the session),
 * or time of day "14:02", "14:02:30", "14h02" (collector's time zone, on the session's day).
 */
export function parseTime(store: SessionStore, sessionId: number, value: string | number): number {
  const s = store.get(sessionId)!;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new QueryError(`unreadable time: ${value}`);
    return value < 1e11 ? s.startedAt + value * 1000 : value;
  }
  const v = value.trim();
  if (/^\+\d+(\.\d+)?$/.test(v)) return s.startedAt + Number(v.slice(1)) * 1000;
  if (/^\d{10,}$/.test(v)) return Number(v);
  const hm = /^(\d{1,2})\s*[:h]\s*(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(v);
  if (hm) {
    const d = new Date(s.startedAt);
    d.setHours(Number(hm[1]), Number(hm[2]), Number(hm[3] ?? 0), Number((hm[4] ?? "0").padEnd(3, "0")));
    return d.getTime();
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new QueryError(`unreadable time: ${value} (examples: 2026-12-01T14:02:00Z, 14:02, +12.5)`);
  return t;
}

/** MB, one decimal. */
const mb = (bytes: number) => Math.round(bytes / 104_857.6) / 10;

export function listSessions(store: SessionStore, limit = 20) {
  const bytes = new Map(store.list().map((x) => [x.id, x.bytes]));
  const rows = store.db.prepare(`SELECT id, name, kind, origin, reason, trigger_occurrences,
    CASE WHEN last_trigger_at IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', last_trigger_at / 1000.0, 'unixepoch') END AS last_trigger,
    started, ended, duration_s, recording, events, clients, headline
    FROM session_overview ORDER BY id DESC LIMIT ?`).all(Math.min(Math.max(limit, 1), 200)) as { id: number }[];
  // Estimated size of each session in the file (share of used space, prorated by events).
  return rows.map((r) => ({ ...r, size_mb: mb(bytes.get(r.id) ?? 0) }));
}

/** Size of the sessions file, in MB. */
export function storageSummary(store: SessionStore) {
  const s = store.storage();
  return { file_mb: mb(s.fileBytes), free_mb: mb(s.freeBytes) };
}

interface ClientRow { agent: string; ns: string; sid: string; label: string | null; connected_at: number | null; disconnected_at: number | null; disconnect_reason: string | null; unsent: number | null }

/** Clients matching an identifier or a readable name. */
function findClients(db: DatabaseSync, sessionId: number, client: string): ClientRow[] {
  return db.prepare(`SELECT agent, ns, sid, label, connected_at, disconnected_at, disconnect_reason, unsent FROM clients
    WHERE session_id = ? AND (sid = ?2 OR label = ?2)`).all(sessionId, client) as unknown as ClientRow[];
}

function ensureDerived(store: SessionStore, sessionId: number) {
  const s = store.get(sessionId)!;
  if (!s.indexed) throw new QueryError("session being converted (file from a previous version): try again in a moment");
  // Session in progress: memberships and players recomputed on demand.
  if (s.endedAt === null) store.summary(sessionId);
}

export interface EventFilter {
  session?: number | string;
  from?: string | number;
  to?: string | number;
  kinds?: string[];
  ev?: string;
  client?: string;
  group?: string;
  limit?: number;
  /** event number: for the next page */
  after?: number;
}

const EVENT_COLUMNS = "id, time, t, agent, kind, ns, sid, ev, bytes, msg_id, cause, sender, targets, excluded, recipients, group_name, wait_ms, packets, unsent, reason, trigger_source, occurrences, label";

/** Filtered events, in order, by pages (500 at most). */
export function queryEvents(store: SessionStore, f: EventFilter) {
  const sessionId = resolveSession(store, f.session);
  ensureDerived(store, sessionId);
  const where = ["session_id = ?"];
  const args: (string | number)[] = [sessionId];
  if (f.from !== undefined) { where.push("t >= ?"); args.push(parseTime(store, sessionId, f.from)); }
  if (f.to !== undefined) { where.push("t <= ?"); args.push(parseTime(store, sessionId, f.to)); }
  if (f.kinds?.length) { where.push(`kind IN (${f.kinds.map(() => "?").join(", ")})`); args.push(...f.kinds); }
  if (f.ev) { where.push("ev = ?"); args.push(f.ev); }
  if (f.client) {
    const sids = findClients(store.db, sessionId, f.client).map((c) => c.sid);
    if (!sids.includes(f.client)) sids.push(f.client);
    const marks = sids.map(() => "?").join(", ");
    where.push(`(sid IN (${marks}) OR sender IN (${marks}) OR EXISTS (SELECT 1 FROM json_each(targets) g WHERE g.value IN (${marks})))`);
    args.push(...sids, ...sids, ...sids);
  }
  if (f.group) {
    where.push("(group_name = ? OR EXISTS (SELECT 1 FROM json_each(targets) g WHERE g.value = ?) OR EXISTS (SELECT 1 FROM json_each(excluded) x WHERE x.value = ?))");
    args.push(f.group, f.group, f.group);
  }
  if (f.after !== undefined) { where.push("id > ?"); args.push(f.after); }
  const limit = Math.min(Math.max(f.limit ?? 100, 1), 500);
  const rows = store.db.prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE ${where.join(" AND ")} ORDER BY t, id LIMIT ?`).all(...args, limit + 1) as Record<string, unknown>[];
  const more = rows.length > limit;
  if (more) rows.pop();
  return {
    session: sessionId,
    events: rows.map(compact),
    next_after: more ? rows[rows.length - 1].id : null,
    note: more ? "more events follow: call again with after = next_after (ordered by t then id)" : undefined,
  };
}

/** Removes empty columns from a row (shorter answers). */
function compact(r: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === null || v === undefined) continue;
    out[k] = (k === "targets" || k === "excluded") && typeof v === "string" ? JSON.parse(v) : v;
  }
  return out;
}

/** Cause and effects of an event: the incoming message that caused it, and everything that message caused. */
export function trace(store: SessionStore, sessionRef: number | string | undefined, eventId: number) {
  const sessionId = resolveSession(store, sessionRef);
  const get = store.db.prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE session_id = ? AND id = ?`);
  const e = get.get(sessionId, eventId) as Record<string, unknown> | undefined;
  if (!e) throw new QueryError(`event ${eventId} not in session ${sessionId}`);
  let origin: Record<string, unknown> | undefined;
  if (e.kind === "in" && e.msg_id != null) origin = e;
  else if (e.cause != null) {
    origin = store.db.prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE session_id = ? AND agent = ? AND msg_id = ?`).get(sessionId, e.agent as string, e.cause as number) as Record<string, unknown> | undefined;
  }
  const effects = origin
    ? (store.db.prepare(`SELECT ${EVENT_COLUMNS} FROM events INDEXED BY events_by_cause WHERE session_id = ? AND agent = ? AND cause = ? ORDER BY t, id LIMIT 500`)
        .all(sessionId, origin.agent as string, origin.msg_id as number) as Record<string, unknown>[])
    : [];
  const notes: string[] = [];
  if (e.kind !== "in" && e.cause == null) {
    notes.push(e.kind === "bcast" || e.kind === "out" || e.kind === "join" || e.kind === "leave"
      ? "no cause recorded: sent outside the handling of a message (timer, server tick, connection) or cause → effect link cut by the cost ceiling"
      : "this kind of event has no cause");
  } else if (e.cause != null && !origin) {
    notes.push("the incoming message that caused it predates the start of the session");
  }
  if (origin && effects.length === 0) notes.push("this incoming message caused no send and no group change");
  return { session: sessionId, event: compact(e), cause: origin && origin !== e ? compact(origin) : origin === e ? "(this is the incoming message)" : null, effects: effects.map(compact), notes };
}

interface Membership { group_name: string; from_t: number; from_exact: number; to_t: number | null; to_exact: number }

const STATUS_RANK: Record<string, number> = { delivered: 7, delivered_late: 6, never_written: 5, excluded: 4, not_targeted: 3, disconnected: 3, unknown_membership: 2, not_sent: 1 };

/**
 * "Why didn't this client receive this message around this time?": every send of the
 * message around that time and, for each one, whether the client was targeted and why.
 */
export function whyNotReceived(store: SessionStore, args: { session?: number | string; client: string; ev?: string; at: string | number; window_s?: number }) {
  const sessionId = resolveSession(store, args.session);
  ensureDerived(store, sessionId);
  const db = store.db;
  const at = parseTime(store, sessionId, args.at);
  const w = Math.min(Math.max(args.window_s ?? 5, 0.1), 120) * 1000;
  const t0 = at - w;
  const t1 = at + w;
  const lines: string[] = [];
  const window = { from: iso(t0), to: iso(t1) };

  const found = findClients(db, sessionId, args.client);
  if (found.length === 0) {
    const some = db.prepare("SELECT sid, label FROM clients WHERE session_id = ? ORDER BY messages_in DESC LIMIT 15").all(sessionId);
    return { session: sessionId, verdict: "unknown_client", explanation: [`no client "${args.client}" in session ${sessionId} (neither identifier nor readable name)`], clients_example: some };
  }
  if (found.length > 1) lines.push(`${found.length} connections match "${args.client}": each one is examined`);

  const memberships = db.prepare(`SELECT group_name, from_t, from_exact, to_t, to_exact FROM memberships
    WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? ORDER BY from_t`);
  const groupsAt = (ms: Membership[], t: number) => ms.filter((m) => m.from_t <= t && (m.to_t === null || m.to_t > t));
  /** group leave and the message that caused it */
  const leaveCause = db.prepare(`SELECT l.id, l.cause, c.sid AS by_sid, c.ev AS by_ev, c.id AS by_event FROM events l
    LEFT JOIN events c ON c.session_id = l.session_id AND c.agent = l.agent AND c.msg_id = l.cause
    WHERE l.session_id = ? AND l.agent = ? AND l.ns = ? AND l.sid = ? AND l.group_name = ? AND l.kind = 'leave' AND l.t = ?`);
  const causeOf = db.prepare("SELECT sid, ev FROM events WHERE session_id = ? AND agent = ? AND msg_id = ?");
  const describeExit = (agent: string, ns: string, sid: string, m: Membership, disconnectedAt: number | null): string => {
    if (m.to_t === disconnectedAt) return `left ${m.group_name} on disconnect, ${iso(m.to_t)}`;
    if (!m.to_exact) return `left ${m.group_name} at ${iso(m.to_t)} at the latest (leave not seen, found by a snapshot)`;
    const l = leaveCause.get(sessionId, agent, ns, sid, m.group_name, m.to_t!) as { id: number; by_sid: string | null; by_ev: string | null; by_event: number | null; cause: number | null } | undefined;
    if (!l) return `left ${m.group_name} at ${iso(m.to_t)} (disconnection)`;
    const by = l.by_ev ? ` — caused by handling message "${l.by_ev}" from ${l.by_sid === sid ? "this client itself" : l.by_sid} (event ${l.by_event})` : l.cause == null ? " — outside the handling of a message (timer, other server code)" : "";
    return `left ${m.group_name} at ${iso(m.to_t)} (event ${l.id})${by}`;
  };

  const results: Record<string, unknown>[] = [];
  let skipped = 0;

  for (const c of found) {
    const who = c.label ? `${c.sid} (${c.label})` : c.sid;
    const ms = memberships.all(sessionId, c.agent, c.ns, c.sid) as unknown as Membership[];
    const ownGroups = new Set(ms.map((m) => m.group_name));
    const connectedAtT = (t: number) => (c.connected_at === null || c.connected_at <= t) && (c.disconnected_at === null || c.disconnected_at > t);
    if (c.disconnected_at !== null && c.disconnected_at <= t1) lines.push(`${who} disconnected at ${iso(c.disconnected_at)} (${c.disconnect_reason ?? "unknown reason"})${c.unsent ? `, ${c.unsent} packet(s) never written to the network (left in its send queue)` : ""}`);
    if (c.connected_at !== null && c.connected_at >= t0) lines.push(`${who} connected at ${iso(c.connected_at)}`);
    const known = ms.length > 0;
    const g = groupsAt(ms, at);
    lines.push(known
      ? `groups of ${who} at ${iso(at)}: ${g.length ? g.map((m) => m.group_name + (m.from_exact ? "" : " (join not seen)")).join(", ") : "none"}`
      : `groups of ${who} unknown: no snapshot and no group join recorded for this client`);
    // Group leaves: the last one before that time for each group left, and those within the window.
    const current = new Set(g.map((m) => m.group_name));
    for (const group of ownGroups) {
      const exits = ms.filter((m) => m.group_name === group && m.to_t !== null && m.to_t <= t1);
      const last = exits.filter((m) => m.to_t! <= at).at(-1);
      if (last && !current.has(group)) lines.push(`${who} ${describeExit(c.agent, c.ns, c.sid, last, c.disconnected_at)}`);
      for (const m of exits) if (m !== last && m.to_t! >= t0) lines.push(`${who} ${describeExit(c.agent, c.ns, c.sid, m, c.disconnected_at)}`);
      for (const m of ms) if (m.group_name === group && m.from_exact && m.from_t >= t0 && m.from_t <= t1) lines.push(`${who} joined ${group} at ${iso(m.from_t)}`);
    }

    // Packets never written: the last sends to this client before it left.
    const neverWritten = new Set<number>();
    if (c.unsent && c.disconnected_at !== null) {
      const last = db.prepare(`SELECT event_id, t FROM deliveries WHERE session_id = ? AND agent = ? AND ns = ? AND recipient = ? AND t <= ? AND t >= ?
        ORDER BY t DESC LIMIT ?`).all(sessionId, c.agent, c.ns, c.sid, c.disconnected_at, c.disconnected_at - 300_000, c.unsent) as { event_id: number; t: number }[];
      for (const r of last) neverWritten.add(r.event_id);
      if (last.length) lines.push(`the last ${last.length} send(s) to ${who} before it left, since ${iso(last.at(-1)!.t)}, never went out: client no longer reading (slow or stuck)`);
    }

    const evClause = args.ev ? "AND ev = ?" : "";
    const evArgs = args.ev ? [args.ev] : [];
    const direct = db.prepare(`SELECT id, t, ev, bytes FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND kind = 'out' AND sid = ? AND t BETWEEN ? AND ? ${evClause} ORDER BY t LIMIT 100`)
      .all(sessionId, c.agent, c.ns, c.sid, t0, t1, ...evArgs) as { id: number; t: number; ev: string; bytes: number }[];
    for (const d of direct) {
      const unsent = neverWritten.has(d.id);
      results.push({ event_id: d.id, time: iso(d.t), kind: "out", ev: d.ev, bytes: d.bytes, client: c.sid,
        status: unsent ? "never_written" : "delivered", detail: unsent ? "direct send, left in the send queue: never written to the network" : "direct send to this client" });
    }
    const bcasts = db.prepare(`SELECT id, t, ev, sender, targets, excluded, recipients, cause FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND kind = 'bcast'
      AND t BETWEEN ? AND ? ${evClause} ORDER BY t LIMIT 2000`).all(sessionId, c.agent, c.ns, t0, t1, ...evArgs) as { id: number; t: number; ev: string; sender: string; targets: string; excluded: string; recipients: number; cause: number | null }[];
    for (const b of bcasts) {
      const targets = JSON.parse(b.targets) as string[];
      const excluded = JSON.parse(b.excluded) as string[];
      const mine = groupsAt(ms, b.t).map((m) => m.group_name);
      const base = { event_id: b.id, time: iso(b.t), kind: "bcast", ev: b.ev, client: c.sid, targets: targets.length ? targets : "(whole space)", excluded, recipients: b.recipients, sender: b.sender, cause: b.cause };
      let status: string;
      let detail: string;
      if (!connectedAtT(b.t)) {
        status = "disconnected";
        detail = c.disconnected_at !== null && c.disconnected_at <= b.t ? "client already disconnected" : "client not connected yet";
      } else if (excluded.includes(c.sid)) {
        status = "excluded";
        const origin = b.cause != null ? (causeOf.get(sessionId, c.agent, b.cause) as { sid: string; ev: string } | undefined) : undefined;
        detail = origin?.sid === c.sid
          ? `excluded: sent in reply to its own message "${origin.ev}" (socket.to(...) excludes the sender), normal behavior`
          : b.sender === c.sid && b.cause == null
            ? "excluded by name by the send (except): not a reply to a message from this client (no cause), so not the usual sender exclusion; Sockpit shows it as the sender because a single client was excluded"
            : "excluded by name by the send (except)";
      } else if (excluded.some((x) => mine.includes(x))) {
        status = "excluded";
        detail = `excluded because it was in the excluded group ${excluded.find((x) => mine.includes(x))}`;
      } else if (targets.length === 0 || targets.includes(c.sid) || targets.some((t) => mine.includes(t))) {
        status = neverWritten.has(b.id) ? "never_written" : "delivered";
        detail = targets.length === 0 ? "broadcast to the whole space" : targets.includes(c.sid) ? "targeted directly" : `member of ${targets.filter((t) => mine.includes(t)).join(", ")}`;
        if (status === "never_written") detail += "; left in the send queue: never written to the network";
      } else if (!known) {
        status = "unknown_membership";
        detail = "targeted groups; the client's groups are unknown";
      } else {
        status = "not_targeted";
        const former = targets.filter((t) => ownGroups.has(t));
        if (former.length === 0) { skipped++; continue; } // broadcast to other groups: unrelated
        const m = ms.filter((x) => former.includes(x.group_name) && x.to_t !== null && x.to_t <= b.t).at(-1);
        detail = m
          ? `targeted ${former.join(", ")}, which the client had left at ${iso(m.to_t)}`
          : `targeted ${former.join(", ")}, which the client had not joined yet`;
      }
      results.push({ ...base, status, detail });
    }

    const wire = db.prepare("SELECT t, wait_ms, packets FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? AND kind = 'wire' AND t BETWEEN ? AND ? ORDER BY t")
      .all(sessionId, c.agent, c.ns, c.sid, t0 - 5000, t1 + 5000) as { t: number; wait_ms: number; packets: number }[];
    if (wire.length) {
      lines.push(`delayed network write for this client: ${wire.slice(0, 10).map((x) => `${iso(x.t)} (${Math.round(x.wait_ms)} ms, ${x.packets} packets)`).join("; ")} — slow client or saturated network`);
      for (const r of results) if (r.status === "delivered") r.status = "delivered_late";
    }
  }
  if (skipped) lines.push(`${skipped} other broadcast(s) in the window targeted groups this client was never in: unrelated, not listed`);

  if (results.length === 0) {
    if (args.ev) {
      const near = db.prepare(`SELECT
          (SELECT max(t) FROM events WHERE session_id = ?1 AND ev = ?2 AND kind IN ('out', 'bcast') AND t < ?3) AS before,
          (SELECT min(t) FROM events WHERE session_id = ?1 AND ev = ?2 AND kind IN ('out', 'bcast') AND t > ?4) AS after,
          (SELECT count(*) FROM events WHERE session_id = ?1 AND ev = ?2 AND kind IN ('out', 'bcast')) AS total`).get(sessionId, args.ev, t0, t1) as { before: number | null; after: number | null; total: number };
      lines.push(near.total === 0
        ? `"${args.ev}" was never sent during the session (check the exact name: query_events or bandwidth)`
        : `no send of "${args.ev}" in the window; the closest before: ${iso(near.before) ?? "none"}, after: ${iso(near.after) ?? "none"}`);
      const counted = db.prepare("SELECT sum(n) AS n FROM counters WHERE session_id = ? AND ev = ? AND dir IN ('out', 'bcast') AND t_to >= ? AND t_from <= ?").get(sessionId, args.ev, t0, t1) as { n: number | null };
      if (counted.n) lines.push(`but the counters count ${counted.n} in this window: detail is missing (module idle or events lost)`);
    } else {
      lines.push("no send to this client in the window");
    }
  }

  // Verdict: the best outcome among the sends examined; the most telling first.
  let verdict = "not_sent";
  for (const r of results) if ((STATUS_RANK[r.status as string] ?? 0) > (STATUS_RANK[verdict] ?? 0)) verdict = r.status as string;
  results.sort((x, y) => (STATUS_RANK[y.status as string] ?? 0) - (STATUS_RANK[x.status as string] ?? 0) || String(x.time).localeCompare(String(y.time)));
  const shown = results.slice(0, 60);
  if (results.length > shown.length) lines.push(`${results.length - shown.length} more send(s) not listed (reduce window_s or specify ev)`);

  // What may skew the answer.
  const caveats: string[] = [];
  const watch = db.prepare("SELECT count(*) AS n FROM batches WHERE session_id = ? AND mode = 'watch' AND at BETWEEN ? AND ?").get(sessionId, t0 - 1000, t1 + 1000) as { n: number };
  if (watch.n) caveats.push("module idle during part of the window: no per-message detail (counters only)");
  const dropped = db.prepare("SELECT sum(dropped) AS n FROM batches WHERE session_id = ? AND at BETWEEN ? AND ?").get(sessionId, t0 - 1000, t1 + 1000) as { n: number | null };
  if (dropped.n) caveats.push(`${dropped.n} event(s) lost by the module around that time`);
  const shed = db.prepare("SELECT DISTINCT shed FROM agent_windows WHERE session_id = ? AND shed IS NOT NULL AND t_to >= ? AND t_from <= ?").all(sessionId, t0, t1) as { shed: string }[];
  if (shed.length) caveats.push(`cost ceiling reached: ${[...new Set(shed.flatMap((r) => JSON.parse(r.shed) as string[]))].join(", ")} not tracked at that time`);
  const s = store.get(sessionId)!;
  if (t1 < s.startedAt || (s.endedAt !== null && t0 > s.endedAt)) caveats.push(`the window is outside the session (${iso(s.startedAt)} → ${iso(s.endedAt)})`);
  caveats.push("\"received\" = written to the network by the server (the client may have lost it afterwards); recipients rebuilt from groups");

  const VERDICT: Record<string, string> = {
    delivered: "received (written to the network)",
    delivered_late: "received, but late (delayed network write)",
    never_written: "not received: sent, but left in the server's send queue (client no longer reading), never written to the network",
    excluded: "not received: excluded from the send",
    not_targeted: "not received: the client was not (or no longer) in the target groups",
    disconnected: "not received: client disconnected",
    unknown_membership: "undetermined: client's groups unknown",
    not_sent: "not received: nothing was sent in the window",
  };
  return { session: sessionId, client: args.client, ev: args.ev ?? null, at: iso(at), window, verdict, verdict_text: VERDICT[verdict], explanation: lines, sends: shown, caveats };
}

/** Traffic by type (totals, rate); with `ev`, also second by second. */
export function bandwidth(store: SessionStore, args: { session?: number | string; ev?: string; from?: string | number; to?: string | number }) {
  const sessionId = resolveSession(store, args.session);
  const s = store.get(sessionId)!;
  const from = args.from !== undefined ? parseTime(store, sessionId, args.from) : -Infinity;
  const to = args.to !== undefined ? parseTime(store, sessionId, args.to) : Infinity;
  const lo = Number.isFinite(from) ? from : -1e15;
  const hi = Number.isFinite(to) ? to : 1e15;
  const span = (db: DatabaseSync) => {
    const r = db.prepare("SELECT min(t) AS a, max(t) AS b FROM events WHERE session_id = ? AND t BETWEEN ? AND ?").get(sessionId, lo, hi) as { a: number | null; b: number | null };
    return Math.max(1, ((r.b ?? s.startedAt) - (r.a ?? s.startedAt)) / 1000);
  };
  // Whole session, no filter: the summary's totals, already computed.
  const sum = args.ev === undefined && args.from === undefined && args.to === undefined && s.endedAt !== null ? store.summary(sessionId) : undefined;
  if (sum && Array.isArray(sum.all_types)) {
    const seconds = Math.max(1, (sum.session as { duration_s: number }).duration_s);
    const all = sum.all_types as { n: number; delivered_bytes: number }[];
    return {
      session: sessionId, seconds,
      types: all.slice(0, 100).map((r) => ({ ...r, per_s: Math.round((r.n / seconds) * 10) / 10, delivered_bytes_per_s: Math.round(r.delivered_bytes / seconds) })),
      note: "totals for the whole session; with ev, from or to: detail and second-by-second series",
    };
  }
  const seconds = span(store.db);
  const types = store.db.prepare(`SELECT kind AS dir, coalesce(ev, '(unnamed)') AS ev, count(*) AS n, coalesce(sum(bytes), 0) AS bytes,
      sum(CASE kind WHEN 'out' THEN 1 WHEN 'bcast' THEN recipients ELSE 0 END) AS deliveries,
      coalesce(sum(CASE kind WHEN 'bcast' THEN bytes * recipients ELSE bytes END), 0) AS delivered_bytes
    FROM events WHERE session_id = ? AND kind IN ('in', 'out', 'bcast') AND t BETWEEN ? AND ? ${args.ev ? "AND ev = ?" : ""}
    GROUP BY kind, ev ORDER BY delivered_bytes DESC LIMIT 100`).all(sessionId, lo, hi, ...(args.ev ? [args.ev] : [])) as { n: number; delivered_bytes: number; deliveries: number }[];
  const withRates = types.map((r) => ({ ...r, per_s: Math.round((r.n / seconds) * 10) / 10, delivered_bytes_per_s: Math.round(r.delivered_bytes / seconds) }));
  const counters = store.db.prepare("SELECT count(*) AS n FROM counters WHERE session_id = ?").get(sessionId) as { n: number };
  let series: unknown[] | undefined;
  if (args.ev) {
    series = store.db.prepare(`SELECT (t / 1000) * 1000 AS second, count(*) AS n, sum(CASE kind WHEN 'bcast' THEN recipients WHEN 'out' THEN 1 ELSE 0 END) AS deliveries,
        coalesce(sum(CASE kind WHEN 'bcast' THEN bytes * recipients ELSE bytes END), 0) AS delivered_bytes
      FROM events WHERE session_id = ? AND ev = ? AND t BETWEEN ? AND ? GROUP BY t / 1000 ORDER BY second LIMIT 600`).all(sessionId, args.ev, lo, hi)
      .map((r) => ({ ...(r as object), second: iso((r as { second: number }).second) }));
  }
  return {
    session: sessionId, seconds: Math.round(seconds * 10) / 10, types: withRates, series,
    note: counters.n ? "per-message detail; the counters table (SQL) also covers idle periods" : undefined,
  };
}

/** Differences between two sessions: rate by type, players, anomalies. */
export function compareSessions(store: SessionStore, a: number | string, b: number | string) {
  const ida = resolveSession(store, a);
  const idb = resolveSession(store, b);
  const sa = store.summary(ida) as Record<string, any>;
  const sb = store.summary(idb) as Record<string, any>;
  const ba = bandwidth(store, { session: ida });
  const bb = bandwidth(store, { session: idb });
  const key = (r: { dir: string; ev: string }) => `${r.dir} ${r.ev}`;
  const ma = new Map(ba.types.map((r: any) => [key(r), r]));
  const mb = new Map(bb.types.map((r: any) => [key(r), r]));
  const rows = [...new Set([...ma.keys(), ...mb.keys()])].map((k) => {
    const x: any = ma.get(k);
    const y: any = mb.get(k);
    const pa = x?.per_s ?? 0;
    const pb = y?.per_s ?? 0;
    return {
      type: k, a_per_s: pa, b_per_s: pb, change: pa ? `${Math.round(((pb - pa) / pa) * 100)}%` : pb ? "new" : "0",
      a_delivered_bytes_per_s: x?.delivered_bytes_per_s ?? 0, b_delivered_bytes_per_s: y?.delivered_bytes_per_s ?? 0,
    };
  }).sort((p, q) => Math.abs(q.b_delivered_bytes_per_s - q.a_delivered_bytes_per_s) - Math.abs(p.b_delivered_bytes_per_s - p.a_delivered_bytes_per_s));
  return {
    a: { id: ida, headline: sa.headline, clients: sa.clients, groups: sa.groups, rates_per_s: sa.rates_per_s, anomalies: sa.anomalies },
    b: { id: idb, headline: sb.headline, clients: sb.clients, groups: sb.groups, rates_per_s: sb.rates_per_s, anomalies: sb.anomalies },
    types: rows.slice(0, 50),
    note: "types ranked by rate difference in delivered bytes; rates are per second, to compare sessions of different durations",
  };
}

/** One client: connection, groups over time, messages sent and received. */
export function clientInfo(store: SessionStore, args: { session?: number | string; client: string }) {
  const sessionId = resolveSession(store, args.session);
  ensureDerived(store, sessionId);
  const found = findClients(store.db, sessionId, args.client);
  if (!found.length) throw new QueryError(`no client "${args.client}" in session ${sessionId}`);
  return {
    session: sessionId,
    clients: found.map((c) => {
      const ms = store.db.prepare("SELECT group_name, from_t, from_exact, to_t, to_exact FROM memberships WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? ORDER BY from_t")
        .all(sessionId, c.agent, c.ns, c.sid) as unknown as Membership[];
      const sent = store.db.prepare("SELECT coalesce(ev, '(unnamed)') AS ev, count(*) AS n, sum(bytes) AS bytes FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? AND kind = 'in' GROUP BY ev ORDER BY n DESC LIMIT 30")
        .all(sessionId, c.agent, c.ns, c.sid);
      const direct = store.db.prepare("SELECT coalesce(ev, '(unnamed)') AS ev, count(*) AS n FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? AND kind = 'out' GROUP BY ev ORDER BY n DESC LIMIT 30")
        .all(sessionId, c.agent, c.ns, c.sid);
      const wire = store.db.prepare("SELECT count(*) AS n, max(wait_ms) AS max FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? AND kind = 'wire'")
        .get(sessionId, c.agent, c.ns, c.sid);
      return {
        agent: c.agent, ns: c.ns, sid: c.sid, label: c.label,
        connected_at: iso(c.connected_at) ?? "before the start of the session", disconnected_at: iso(c.disconnected_at),
        disconnect_reason: c.disconnect_reason, unsent: c.unsent,
        groups: ms.map((m) => ({ group: m.group_name, from: iso(m.from_t), from_exact: !!m.from_exact, to: iso(m.to_t), to_exact: !!m.to_exact })),
        sent_by_type: sent, direct_received_by_type: direct, delayed_writes: wire,
      };
    }),
  };
}
