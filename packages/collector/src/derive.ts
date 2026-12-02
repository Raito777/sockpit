/**
 * What is computed at the end of a session, from its events and snapshots:
 * - `memberships`: who was in which group, when (joins and leaves seen, or inferred from a
 *   snapshot or the start of the session);
 * - `clients`: one player per row (connection, disconnection, name, messages sent);
 * - the session summary (JSON in `sessions.summary`).
 */

import type { DatabaseSync } from "node:sqlite";
import type { Snapshot } from "@sockpit/protocol";

interface Fact {
  t: number;
  order: number;
  agent: string;
  kind: "connect" | "disconnect" | "join" | "leave" | "snapshot";
  ns?: string;
  sid?: string;
  group?: string;
  label?: string | null;
  reason?: string | null;
  unsent?: number | null;
  snapshot?: Snapshot;
}

interface Membership {
  agent: string; ns: string; sid: string; group: string;
  from: number; fromExact: number; to: number | null; toExact: number;
}

interface ClientRow {
  agent: string; ns: string; sid: string; label: string | null;
  connectedAt: number | null; disconnectedAt: number | null; reason: string | null; unsent: number | null;
}

interface Activity { agent: string; ns: string; sid: string; first: number; last: number; messagesIn: number; bytesIn: number }

/** Rebuilds a session's `memberships` and `clients` (replaces what existed). */
function deriveMemberships(db: DatabaseSync, sessionId: number, sessionStart: number, activity: Map<string, Activity>) {
  const facts: Fact[] = [];
  let order = 0;
  const rows = db.prepare(`SELECT t, agent, kind, ns, sid, group_name, label, reason, unsent FROM events
    WHERE session_id = ? AND kind IN ('connect', 'disconnect', 'join', 'leave') ORDER BY t, id`).all(sessionId) as {
    t: number; agent: string; kind: Fact["kind"]; ns: string; sid: string; group_name: string | null;
    label: string | null; reason: string | null; unsent: number | null;
  }[];
  for (const r of rows) {
    facts.push({ t: r.t, order: order++, agent: r.agent, kind: r.kind, ns: r.ns, sid: r.sid, group: r.group_name ?? undefined, label: r.label, reason: r.reason, unsent: r.unsent });
  }
  for (const r of db.prepare("SELECT agent, t, body FROM snapshots WHERE session_id = ? ORDER BY t, id").all(sessionId) as { agent: string; t: number; body: string }[]) {
    facts.push({ t: r.t, order: order++, agent: r.agent, kind: "snapshot", snapshot: JSON.parse(r.body) as Snapshot });
  }
  facts.sort((a, b) => a.t - b.t || a.order - b.order);

  const out: Membership[] = [];
  const clients = new Map<string, ClientRow>();
  /** open memberships: key agent|ns|sid|group */
  const open = new Map<string, Membership>();
  /** last time this client was seen joining or leaving this group */
  const touched = new Map<string, number>();
  const key = (agent: string, ns: string, sid: string, group: string) => `${agent}\u0000${ns}\u0000${sid}\u0000${group}`;
  const clientKey = (agent: string, ns: string, sid: string) => `${agent}\u0000${ns}\u0000${sid}`;
  const client = (agent: string, ns: string, sid: string) => {
    const k = clientKey(agent, ns, sid);
    let c = clients.get(k);
    if (!c) {
      c = { agent, ns, sid, label: null, connectedAt: null, disconnectedAt: null, reason: null, unsent: null };
      clients.set(k, c);
    }
    return c;
  };
  /** presumed start of a membership whose join was not seen */
  const presumedStart = (agent: string, ns: string, sid: string, k: string) =>
    touched.get(k) ?? clients.get(clientKey(agent, ns, sid))?.connectedAt ?? sessionStart;

  for (const f of facts) {
    if (f.kind === "snapshot") {
      for (const [ns, { sockets }] of Object.entries(f.snapshot!.namespaces)) {
        const present = new Set<string>();
        for (const s of sockets) {
          const c = client(f.agent, ns, s.sid);
          if (s.label && !c.label) c.label = s.label;
          for (const g of s.groups) {
            const k = key(f.agent, ns, s.sid, g);
            present.add(k);
            if (!open.has(k)) {
              open.set(k, { agent: f.agent, ns, sid: s.sid, group: g, from: presumedStart(f.agent, ns, s.sid, k), fromExact: 0, to: null, toExact: 0 });
            }
          }
        }
        // Open memberships missing from the snapshot: left without us seeing it.
        for (const [k, m] of open) {
          if (m.agent !== f.agent || m.ns !== ns || present.has(k)) continue;
          m.to = f.t;
          m.toExact = 0;
          out.push(m);
          open.delete(k);
        }
      }
      continue;
    }
    const { agent, ns, sid } = f as Required<Pick<Fact, "agent" | "ns" | "sid">>;
    const c = client(agent, ns, sid);
    if (f.kind === "connect") {
      c.connectedAt = f.t;
      if (f.label) c.label = f.label;
    } else if (f.kind === "disconnect") {
      c.disconnectedAt = f.t;
      c.reason = f.reason ?? null;
      c.unsent = f.unsent ?? null;
      for (const [k, m] of open) {
        if (m.agent !== agent || m.ns !== ns || m.sid !== sid) continue;
        m.to = f.t;
        m.toExact = 1;
        out.push(m);
        open.delete(k);
      }
    } else {
      const k = key(agent, ns, sid, f.group!);
      if (f.kind === "join") {
        if (!open.has(k)) open.set(k, { agent, ns, sid, group: f.group!, from: f.t, fromExact: 1, to: null, toExact: 0 });
      } else {
        const m = open.get(k);
        if (m) {
          m.to = f.t;
          m.toExact = 1;
          out.push(m);
          open.delete(k);
        } else if (!touched.has(k)) {
          // Left a group we never saw it join: it was there from the start.
          out.push({ agent, ns, sid, group: f.group!, from: presumedStart(agent, ns, sid, k), fromExact: 0, to: f.t, toExact: 1 });
        }
      }
      touched.set(k, f.t);
    }
  }
  for (const m of open.values()) out.push(m);

  db.prepare("DELETE FROM memberships WHERE session_id = ?").run(sessionId);
  const ins = db.prepare("INSERT INTO memberships (session_id, agent, ns, sid, group_name, from_t, from_exact, to_t, to_exact) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const m of out) ins.run(sessionId, m.agent, m.ns, m.sid, m.group, m.from, m.fromExact, m.to, m.toExact);

  // Players: those seen in the facts, plus everyone who appears in an event.
  db.prepare("DELETE FROM clients WHERE session_id = ?").run(sessionId);
  const insClient = db.prepare(`INSERT INTO clients (session_id, agent, ns, sid, label, connected_at, disconnected_at, disconnect_reason, unsent,
    first_seen, last_seen, messages_in, bytes_in) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const seen = new Set<string>();
  for (const [k, a] of activity) {
    seen.add(k);
    const c = clients.get(k);
    insClient.run(sessionId, a.agent, a.ns, a.sid, c?.label ?? null, c?.connectedAt ?? null, c?.disconnectedAt ?? null, c?.reason ?? null,
      c?.unsent ?? null, a.first, a.last, a.messagesIn, a.bytesIn);
  }
  for (const [k, c] of clients) {
    if (seen.has(k)) continue;
    insClient.run(sessionId, c.agent, c.ns, c.sid, c.label, c.connectedAt, c.disconnectedAt, c.reason, c.unsent, null, null, 0, 0);
  }
  return { memberships: out, clients };
}

const iso = (t: number | null | undefined) => (t == null ? null : new Date(t).toISOString());

interface ScanRow {
  id: number; t: number; agent: string; kind: string; ns: string | null; sid: string | null; ev: string | null; bytes: number | null;
  recipients: number | null; wait_ms: number | null; unsent: number | null; reason: string | null; trigger_source: string | null;
}

const fromArray = (r: unknown[]): ScanRow => ({
  id: r[0] as number, t: r[1] as number, agent: r[2] as string, kind: r[3] as string, ns: r[4] as string | null, sid: r[5] as string | null,
  ev: r[6] as string | null, bytes: r[7] as number | null, recipients: r[8] as number | null, wait_ms: r[9] as number | null,
  unsent: r[10] as number | null, reason: r[11] as string | null, trigger_source: r[12] as string | null,
});

/** Above this size, a message is flagged as large in the summary. */
const BIG_MESSAGE = 100 * 1024;

/**
 * Computes memberships, players and the summary of a session in a single pass over its events
 * (a whole session can hold more than a million events). Returns the summary.
 */
const key = (agent: string, ns: string, sid: string) => `${agent}\u0000${ns}\u0000${sid}`;

/**
 * Session totals, kept up to date event by event: when batches are written (the end of
 * the session has nothing left to read), or by reading the `events` table again (after a restart).
 */
export class Aggregate {
  readonly activity = new Map<string, Activity>();
  readonly byKind: Record<string, number> = {};
  readonly types = new Map<string, { dir: string; ev: string; n: number; bytes: number; deliveries: number; delivered_bytes: number }>();
  /** bytes received directly (out) per client */
  readonly direct = new Map<string, { sid: string; agent: string; ns: string; n: number; bytes: number; big: number; types: Map<string, number> }>();
  readonly disconnects: Record<string, number> = {};
  wireN = 0;
  wireMax: number | null = null;
  wireWorst: string | null = null;
  unsentN = 0;
  unsentClients = 0;
  large = 0;
  big = 0;
  last = -Infinity;

  add(row: Omit<ScanRow, "id">) {
    if (row.t > this.last) this.last = row.t;
    this.byKind[row.kind] = (this.byKind[row.kind] ?? 0) + 1;
    if (row.sid !== null && row.ns !== null) {
      const k = key(row.agent, row.ns, row.sid);
      let a = this.activity.get(k);
      if (!a) this.activity.set(k, a = { agent: row.agent, ns: row.ns, sid: row.sid, first: row.t, last: row.t, messagesIn: 0, bytesIn: 0 });
      if (row.t < a.first) a.first = row.t;
      if (row.t > a.last) a.last = row.t;
      if (row.kind === "in") { a.messagesIn++; a.bytesIn += row.bytes ?? 0; }
    }
    switch (row.kind) {
      case "in": case "out": case "bcast": {
        const ev = row.ev ?? "(unnamed)";
        const tk = `${row.kind}\u0000${ev}`;
        let ty = this.types.get(tk);
        if (!ty) this.types.set(tk, ty = { dir: row.kind, ev, n: 0, bytes: 0, deliveries: 0, delivered_bytes: 0 });
        const bytes = row.bytes ?? 0;
        const deliveries = row.kind === "out" ? 1 : row.kind === "bcast" ? (row.recipients ?? 0) : 0;
        ty.n++;
        ty.bytes += bytes;
        ty.deliveries += deliveries;
        ty.delivered_bytes += row.kind === "bcast" ? bytes * deliveries : bytes;
        if (bytes > 524_288) this.large++;
        if (bytes > BIG_MESSAGE) this.big++;
        if (row.kind === "out" && row.sid !== null) {
          const k = key(row.agent, row.ns!, row.sid);
          let d = this.direct.get(k);
          if (!d) this.direct.set(k, d = { sid: row.sid, agent: row.agent, ns: row.ns!, n: 0, bytes: 0, big: 0, types: new Map() });
          d.n++;
          d.bytes += bytes;
          if (bytes > BIG_MESSAGE) d.big++;
          d.types.set(ev, (d.types.get(ev) ?? 0) + bytes);
        }
        break;
      }
      case "wire":
        this.wireN++;
        if (this.wireMax === null || (row.wait_ms ?? 0) > this.wireMax) { this.wireMax = row.wait_ms; this.wireWorst = row.sid; }
        break;
      case "disconnect":
        this.disconnects[row.reason ?? "?"] = (this.disconnects[row.reason ?? "?"] ?? 0) + 1;
        if (row.unsent) { this.unsentN += row.unsent; this.unsentClients++; }
        break;
    }
  }

  /** Reads a session's `events` table again (rows as arrays: 3 to 4 times faster than objects). */
  static scan(db: DatabaseSync, sessionId: number): Aggregate {
    const agg = new Aggregate();
    const scan = db.prepare("SELECT id, t, agent, kind, ns, sid, ev, bytes, recipients, wait_ms, unsent, reason, trigger_source FROM events WHERE session_id = ?");
    const arrays = typeof (scan as { setReturnArrays?: unknown }).setReturnArrays === "function";
    if (arrays) (scan as unknown as { setReturnArrays(on: boolean): void }).setReturnArrays(true);
    for (const raw of scan.iterate(sessionId) as Iterable<unknown>) agg.add(arrays ? fromArray(raw as unknown[]) : (raw as ScanRow));
    return agg;
  }
}

/**
 * Computes memberships, players and the summary of a session. With `agg` (totals kept during
 * the recording), without reading the events again. Returns the summary.
 */
export function deriveSession(db: DatabaseSync, sessionId: number, agg: Aggregate = Aggregate.scan(db, sessionId)): Record<string, unknown> {
  const s = db.prepare("SELECT id, name, kind, origin, reason, started_at, ended_at, events FROM sessions WHERE id = ?").get(sessionId) as {
    id: number; name: string; kind: string; origin: string; reason: string | null; started_at: number; ended_at: number | null; events: number;
  };
  const { activity, byKind, types, direct, disconnects, wireN, wireMax, wireWorst, unsentN, unsentClients, large, big, last } = agg;
  const triggers = (db.prepare("SELECT id, t, trigger_source, reason, coalesce(recipients, 1) AS n FROM events WHERE session_id = ? AND kind = 'trigger' ORDER BY t").all(sessionId) as
    { id: number; t: number; trigger_source: string; reason: string; n: number }[])
    .map((r) => ({ event_id: r.id, time: iso(r.t), source: r.trigger_source, reason: r.reason, ...(r.n > 1 ? { occurrences: r.n } : {}) }));
  const triggerCount = triggers.reduce((n, t) => n + (t.occurrences ?? 1), 0);

  const { memberships, clients } = deriveMemberships(db, sessionId, s.started_at, activity);
  const labelOf = (agent: string, ns: string, sid: string) => clients.get(key(agent, ns, sid))?.label ?? null;
  const end = s.ended_at ?? (Number.isFinite(last) ? last : s.started_at);
  const durationS = Math.max(0, (end - s.started_at) / 1000);

  const typeList = [...types.values()].sort((x, y) => y.delivered_bytes - x.delivered_bytes);
  const totalDelivered = typeList.reduce((a, r) => a + r.delivered_bytes, 0);
  const deliveries = typeList.reduce((a, r) => a + r.deliveries, 0);
  const senders = [...activity.values()].filter((a) => a.messagesIn > 0).sort((x, y) => y.messagesIn - x.messagesIn).slice(0, 10)
    .map((a) => ({ sid: a.sid, label: labelOf(a.agent, a.ns, a.sid), messages: a.messagesIn, bytes: a.bytesIn }));
  const recipients = [...direct.values()].sort((x, y) => y.bytes - x.bytes).slice(0, 10).map((d) => ({
    sid: d.sid, label: labelOf(d.agent, d.ns, d.sid), messages: d.n, bytes: d.bytes, big_messages: d.big,
    share_of_delivered_bytes: totalDelivered ? Math.round((d.bytes / totalDelivered) * 1000) / 10 : 0,
    main_type: [...d.types.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null,
  }));

  // Players still connected but out of all their groups (they no longer receive broadcasts).
  const byClient = new Map<string, Membership[]>();
  for (const m of memberships) {
    const k = key(m.agent, m.ns, m.sid);
    const list = byClient.get(k) ?? [];
    list.push(m);
    byClient.set(k, list);
  }
  const groupless: { sid: string; label: string | null; since: string | null; last_group: string }[] = [];
  for (const [k, list] of byClient) {
    const c = clients.get(k);
    if (c?.disconnectedAt != null || list.some((m) => m.to === null)) continue;
    const lastExit = list.reduce((x, y) => ((y.to ?? 0) > (x.to ?? 0) ? y : x));
    groupless.push({ sid: lastExit.sid, label: c?.label ?? null, since: iso(lastExit.to), last_group: lastExit.group });
  }

  const agents = db.prepare("SELECT agent, host, lib, batches, dropped, watch_batches, last_t FROM session_agents WHERE session_id = ?").all(sessionId) as {
    agent: string; host: string; lib: string; batches: number; dropped: number; watch_batches: number; last_t: number;
  }[];
  const silent = s.ended_at === null ? [] : agents.filter((a) => s.ended_at! - a.last_t > 5_000);
  const shed = (db.prepare("SELECT DISTINCT shed FROM agent_windows WHERE session_id = ? AND shed IS NOT NULL").all(sessionId) as { shed: string }[])
    .flatMap((r) => JSON.parse(r.shed) as string[]);
  const snapshots = (db.prepare("SELECT count(*) AS n FROM snapshots WHERE session_id = ?").get(sessionId) as { n: number }).n;
  const overlaps = db.prepare(`SELECT id, kind FROM sessions WHERE id != ?1 AND started_at < ?3 AND coalesce(ended_at, until, started_at) > ?2 ORDER BY id`)
    .all(sessionId, s.started_at, end) as { id: number; kind: string }[];
  const groups = new Set(memberships.map((m) => `${m.agent}\u0000${m.ns}\u0000${m.group}`)).size;
  const unknownMembership = [...clients.keys(), ...activity.keys()].filter((k, i, all) => all.indexOf(k) === i && !byClient.has(k)).length;
  const clientCount = new Set([...clients.keys(), ...activity.keys()]).size;
  const labelled = [...clients.values()].filter((c) => c.label).length;
  const dropped = agents.reduce((a, r) => a + r.dropped, 0);
  const watchBatches = agents.reduce((a, r) => a + r.watch_batches, 0);

  const notes: string[] = [];
  if (triggers.length) notes.push(`${triggerCount} trigger(s)${triggerCount > triggers.length ? ` (identical repeats grouped into ${triggers.length} row(s))` : ""}, the first at ${triggers[0].time}: ${triggers[0].source} — ${triggers[0].reason}`);
  for (const a of silent) {
    const fatal = triggers.some((t) => (t.source === "error" || t.source === "rejection") && Date.parse(t.time!) <= a.last_t + 1000);
    notes.push(`module ${a.agent} sends nothing after ${iso(a.last_t)}, ${Math.round((s.ended_at! - a.last_t) / 1000)} s before the end of the session${fatal ? ": the game process probably stopped on the error" : ": game process stopped, or network cut"}`);
  }
  for (const g of groupless.slice(0, 10)) notes.push(`${g.label ?? g.sid} is still connected but no longer in any group since ${g.since} (left ${g.last_group}): it no longer receives broadcasts`);
  if (groupless.length > 10) notes.push(`${groupless.length - 10} more player(s) without a group`);
  const heavy = recipients[0];
  if (heavy && heavy.share_of_delivered_bytes >= 25 && clientCount > 2) {
    notes.push(`${heavy.label ?? heavy.sid} alone receives ${heavy.share_of_delivered_bytes}% of delivered bytes (${heavy.messages} direct sends, mostly "${heavy.main_type}"${heavy.big_messages ? `, including ${heavy.big_messages} over 100 KB` : ""})`);
  }
  if (unsentN) notes.push(`${unsentN} packet(s) never written to the network, for ${unsentClients} departed client(s): client no longer reading (a write blocked until departure does not show up as "wire")`);
  if (wireN) notes.push(`${wireN} delayed network write(s), up to ${Math.round(wireMax ?? 0)} ms (most affected client: ${wireWorst})`);
  if (dropped) notes.push(`${dropped} event(s) lost by the module: detail is incomplete`);
  if (watchBatches) notes.push(`${watchBatches} idle batch(es): periods without per-message detail (counters only)`);
  if (shed.length) notes.push(`cost ceiling reached: ${[...new Set(shed)].join(", ")} cut at times`);
  if (big) notes.push(`${big} message(s) over 100 KB${large ? `, including ${large} over 512 KiB (the module's trigger threshold)` : ""}`);
  if (snapshots === 0 && unknownMembership > 0) notes.push("no snapshot: players' groups are only known from the joins and leaves seen");
  else if (unknownMembership > 0) notes.push(`${unknownMembership} player(s) with unknown groups`);
  if (overlaps.length) notes.push(`overlaps session ${overlaps.map((o) => `${o.id} (${o.kind})`).join(", ")}: some of the events are there too`);

  const top = typeList[0];
  const headline = [
    `${Math.round(durationS)} s`, `${clientCount} player(s)`, `${groups} group(s)`, `${s.events} events`,
    top ? `heaviest type: ${top.dir} ${top.ev}` : null,
    triggers.length ? `triggered: ${triggers[0].reason}` : null,
    groupless.length ? `${groupless.length} player(s) without a group` : null,
    unsentN ? `${unsentN} packet(s) never written` : null,
  ].filter(Boolean).join(" · ");

  return {
    session: { id: s.id, name: s.name, kind: s.kind, origin: s.origin, reason: s.reason, started: iso(s.started_at), ended: iso(s.ended_at), duration_s: round(durationS) },
    headline,
    clients: clientCount,
    labelled_clients: labelled,
    groups,
    events: byKind,
    deliveries,
    rates_per_s: durationS > 0 ? {
      events: round(s.events / durationS), in: round((byKind.in ?? 0) / durationS),
      deliveries: round(deliveries / durationS), delivered_bytes: round(totalDelivered / durationS),
    } : null,
    top_types: typeList.slice(0, 10),
    all_types: typeList.slice(0, 600),
    top_senders: senders,
    top_direct_recipients: recipients,
    triggers,
    clients_without_group: groupless,
    anomalies: {
      wire_delayed: wireN, wire_max_wait_ms: wireMax, wire_worst_client: wireWorst,
      unsent_packets: unsentN, dropped_events: dropped, watch_batches: watchBatches,
      shed: [...new Set(shed)], big_messages_over_100k: big, large_messages: large, disconnects_by_reason: disconnects,
      clients_without_group: groupless.length, clients_without_known_group: unknownMembership, snapshots,
      silent_agents: silent.map((a) => ({ agent: a.agent, last_seen: iso(a.last_t) })),
    },
    overlapping_sessions: overlaps.map((o) => o.id),
    agents: agents.map(({ last_t, ...a }) => ({ ...a, last_seen: iso(last_t) })),
    notes,
  };
}

const round = (x: number) => Math.round(x * 10) / 10;

/** Markdown summary, to paste into a conversation. */
export function summaryMarkdown(sum: Record<string, unknown>): string {
  const s = sum.session as Record<string, unknown>;
  const a = sum.anomalies as Record<string, unknown>;
  const lines: string[] = [];
  lines.push(`# Session Sockpit ${s.id}${s.name ? ` — ${s.name}` : ""}`);
  lines.push("");
  lines.push(`- ${s.kind} (${s.origin})${s.reason ? `, raison : ${s.reason}` : ""}`);
  lines.push(`- from ${s.started} to ${s.ended ?? "(in progress)"} (UTC), ${s.duration_s} s`);
  lines.push(`- ${sum.headline}`);
  lines.push("");
  const notes = sum.notes as string[];
  if (notes.length) {
    lines.push("## Notes", "", ...notes.map((n) => `- ${n}`), "");
  }
  lines.push("## Heaviest types (delivered bytes)", "", "| direction | type | messages | bytes | deliveries | delivered bytes |", "| --- | --- | --- | --- | --- | --- |");
  for (const t of sum.top_types as { dir: string; ev: string; n: number; bytes: number; deliveries: number; delivered_bytes: number }[]) {
    lines.push(`| ${t.dir} | ${t.ev} | ${t.n} | ${t.bytes} | ${t.deliveries} | ${t.delivered_bytes} |`);
  }
  lines.push("", "## Top senders", "", "| client | name | messages | bytes |", "| --- | --- | --- | --- |");
  for (const t of sum.top_senders as { sid: string; label: string | null; messages: number; bytes: number }[]) {
    lines.push(`| ${t.sid} | ${t.label ?? ""} | ${t.messages} | ${t.bytes} |`);
  }
  lines.push("", "## Top recipients (direct sends)", "", "| client | name | sends | bytes | share of delivered bytes | main type |", "| --- | --- | --- | --- | --- | --- |");
  for (const t of (sum.top_direct_recipients ?? []) as { sid: string; label: string | null; messages: number; bytes: number; share_of_delivered_bytes: number; main_type: string | null }[]) {
    lines.push(`| ${t.sid} | ${t.label ?? ""} | ${t.messages} | ${t.bytes} | ${t.share_of_delivered_bytes} % | ${t.main_type ?? ""} |`);
  }
  const triggers = sum.triggers as { time: string; source: string; reason: string; occurrences?: number }[];
  if (triggers.length) {
    lines.push("", "## Triggers", "", ...triggers.map((t) => `- ${t.time} — ${t.source}: ${t.reason}${t.occurrences ? ` (×${t.occurrences})` : ""}`));
  }
  const groups = (sum.trigger_groups ?? []) as { source: string; reason: string; occurrences: number; first: string; last: string }[];
  if (groups.some((g) => g.occurrences > 1)) {
    lines.push("", "## Repeated errors (recorded once, then counted)", "", "| source | reason | occurrences | first | last |", "| --- | --- | --- | --- | --- |");
    for (const g of groups) lines.push(`| ${g.source} | ${g.reason.replace(/\|/g, "\\|")} | ${g.occurrences} | ${g.first} | ${g.last} |`);
  }
  lines.push("", "## Anomalies", "", "```json", JSON.stringify(a, null, 2), "```", "");
  return lines.join("\n");
}
