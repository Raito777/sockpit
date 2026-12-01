/**
 * Ce qui se calcule à la fin d'une session, à partir de ses événements et de ses instantanés :
 * - `memberships` : qui était dans quel groupe, quand (entrées et sorties vues, ou déduites d'un
 *   instantané ou du début de la session) ;
 * - `clients` : un joueur par ligne (connexion, déconnexion, nom, messages envoyés) ;
 * - le résumé de la session (JSON dans `sessions.summary`).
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

/** Reconstitue `memberships` et `clients` d'une session (remplace ce qui existait). */
export function deriveMemberships(db: DatabaseSync, sessionId: number, sessionStart: number) {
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
  /** appartenances ouvertes : clé agent|ns|sid|groupe */
  const open = new Map<string, Membership>();
  /** dernière fois qu'on a vu entrer ou sortir ce client de ce groupe */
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
  /** début présumé d'une appartenance dont l'entrée n'a pas été vue */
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
        // Appartenances ouvertes absentes de l'instantané : sorties sans qu'on l'ait vu.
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
          // Sortie d'un groupe où on ne l'avait pas vu entrer : il y était depuis le début.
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

  // Joueurs : ceux vus dans les faits, plus tous ceux qui apparaissent dans un événement.
  db.prepare("DELETE FROM clients WHERE session_id = ?").run(sessionId);
  const activity = db.prepare(`SELECT agent, ns, sid, min(t) AS first_seen, max(t) AS last_seen,
      sum(kind = 'in') AS messages_in, coalesce(sum(CASE WHEN kind = 'in' THEN bytes END), 0) AS bytes_in
    FROM events WHERE session_id = ? AND sid IS NOT NULL GROUP BY agent, ns, sid`).all(sessionId) as {
    agent: string; ns: string; sid: string; first_seen: number; last_seen: number; messages_in: number; bytes_in: number;
  }[];
  const insClient = db.prepare(`INSERT INTO clients (session_id, agent, ns, sid, label, connected_at, disconnected_at, disconnect_reason, unsent,
    first_seen, last_seen, messages_in, bytes_in) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const seen = new Set<string>();
  for (const a of activity) {
    const k = clientKey(a.agent, a.ns, a.sid);
    seen.add(k);
    const c = clients.get(k);
    insClient.run(sessionId, a.agent, a.ns, a.sid, c?.label ?? null, c?.connectedAt ?? null, c?.disconnectedAt ?? null, c?.reason ?? null,
      c?.unsent ?? null, a.first_seen, a.last_seen, a.messages_in, a.bytes_in);
  }
  for (const [k, c] of clients) {
    if (seen.has(k)) continue;
    insClient.run(sessionId, c.agent, c.ns, c.sid, c.label, c.connectedAt, c.disconnectedAt, c.reason, c.unsent, null, null, 0, 0);
  }
}

const iso = (t: number | null | undefined) => (t == null ? null : new Date(t).toISOString());

/** Résumé d'une session, pour une personne ou une IA. */
export function summarize(db: DatabaseSync, sessionId: number): Record<string, unknown> {
  const s = db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as {
    id: number; name: string; kind: string; origin: string; reason: string | null; started_at: number; ended_at: number | null; events: number;
  };
  const one = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).get(sessionId, ...args) as T;
  const all = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).all(sessionId, ...args) as T[];

  const last = one<{ t: number | null }>("SELECT max(t) AS t FROM events WHERE session_id = ?").t;
  const end = s.ended_at ?? last ?? s.started_at;
  const durationS = Math.max(0, (end - s.started_at) / 1000);

  const byKind = Object.fromEntries(all<{ kind: string; n: number }>("SELECT kind, count(*) AS n FROM events WHERE session_id = ? GROUP BY kind ORDER BY n DESC").map((r) => [r.kind, r.n]));
  const types = all<{ dir: string; ev: string; n: number; bytes: number; deliveries: number; delivered_bytes: number }>(`
    SELECT kind AS dir, coalesce(ev, '(sans nom)') AS ev, count(*) AS n, coalesce(sum(bytes), 0) AS bytes,
      sum(CASE kind WHEN 'out' THEN 1 WHEN 'bcast' THEN recipients ELSE 0 END) AS deliveries,
      coalesce(sum(CASE kind WHEN 'bcast' THEN bytes * recipients ELSE bytes END), 0) AS delivered_bytes
    FROM events WHERE session_id = ? AND kind IN ('in', 'out', 'bcast') GROUP BY kind, ev ORDER BY delivered_bytes DESC`);
  const senders = all<{ sid: string; label: string | null; messages: number; bytes: number }>(`
    SELECT e.sid, c.label, count(*) AS messages, coalesce(sum(e.bytes), 0) AS bytes FROM events e
    LEFT JOIN clients c ON c.session_id = e.session_id AND c.agent = e.agent AND c.ns = e.ns AND c.sid = e.sid
    WHERE e.session_id = ? AND e.kind = 'in' GROUP BY e.agent, e.ns, e.sid ORDER BY messages DESC LIMIT 10`);
  const triggers = all<{ id: number; t: number; source: string; reason: string }>(
    "SELECT id, t, trigger_source AS source, reason FROM events WHERE session_id = ? AND kind = 'trigger' ORDER BY t");
  const agents = all<{ agent: string; host: string; lib: string; batches: number; dropped: number; watch_batches: number }>(
    "SELECT agent, host, lib, batches, dropped, watch_batches FROM session_agents WHERE session_id = ?");
  const wire = one<{ n: number; max: number | null; worst: string | null }>(
    "SELECT count(*) AS n, max(wait_ms) AS max, (SELECT sid FROM events WHERE session_id = ?1 AND kind = 'wire' ORDER BY wait_ms DESC LIMIT 1) AS worst FROM events WHERE session_id = ?1 AND kind = 'wire'");
  const unsent = one<{ n: number | null; clients: number }>(
    "SELECT sum(unsent) AS n, count(unsent) AS clients FROM events WHERE session_id = ? AND kind = 'disconnect' AND unsent > 0");
  const disconnects = Object.fromEntries(all<{ reason: string; n: number }>(
    "SELECT coalesce(reason, '?') AS reason, count(*) AS n FROM events WHERE session_id = ? AND kind = 'disconnect' GROUP BY reason ORDER BY n DESC").map((r) => [r.reason, r.n]));
  const large = one<{ n: number }>("SELECT count(*) AS n FROM events WHERE session_id = ? AND kind IN ('in', 'out', 'bcast') AND bytes > 524288").n;
  const shed = all<{ shed: string }>("SELECT DISTINCT shed FROM agent_windows WHERE session_id = ? AND shed IS NOT NULL").flatMap((r) => JSON.parse(r.shed) as string[]);
  const clients = one<{ n: number; labelled: number }>("SELECT count(*) AS n, count(label) AS labelled FROM clients WHERE session_id = ?");
  const groups = one<{ n: number }>("SELECT count(DISTINCT agent || ns || group_name) AS n FROM memberships WHERE session_id = ?").n;
  const unknownMembership = one<{ n: number }>(`SELECT count(*) AS n FROM clients c WHERE c.session_id = ? AND NOT EXISTS (
    SELECT 1 FROM memberships m WHERE m.session_id = c.session_id AND m.agent = c.agent AND m.ns = c.ns AND m.sid = c.sid)`).n;
  const snapshots = one<{ n: number }>("SELECT count(*) AS n FROM snapshots WHERE session_id = ?").n;
  const dropped = agents.reduce((a, r) => a + r.dropped, 0);
  const watchBatches = agents.reduce((a, r) => a + r.watch_batches, 0);
  const deliveries = types.reduce((a, r) => a + r.deliveries, 0);

  const notes: string[] = [];
  if (triggers.length) notes.push(`${triggers.length} déclenchement(s), le premier : ${triggers[0].source} — ${triggers[0].reason}`);
  if (wire.n) notes.push(`${wire.n} écriture(s) sur le réseau retardée(s), jusqu'à ${Math.round(wire.max ?? 0)} ms (client le plus touché : ${wire.worst})`);
  if (unsent.n) notes.push(`${unsent.n} paquet(s) jamais écrits, chez ${unsent.clients} client(s) parti(s)`);
  if (dropped) notes.push(`${dropped} événement(s) perdus par le module : le détail est incomplet`);
  if (watchBatches) notes.push(`${watchBatches} lot(s) en veille : périodes sans détail par message (compteurs seulement)`);
  if (shed.length) notes.push(`plafond de coût atteint : ${[...new Set(shed)].join(", ")} coupé(s) par moments`);
  if (large) notes.push(`${large} message(s) de plus de 512 Kio`);
  if (snapshots === 0 && unknownMembership > 0) notes.push("aucun instantané : les groupes des joueurs ne sont connus que par leurs entrées et sorties vues");
  else if (unknownMembership > 0) notes.push(`${unknownMembership} joueur(s) sans groupe connu`);

  const top = types[0];
  const headline = [
    `${Math.round(durationS)} s`,
    `${clients.n} joueur(s)`,
    `${groups} groupe(s)`,
    `${s.events} événements`,
    top ? `type le plus lourd : ${top.dir} ${top.ev}` : null,
    triggers.length ? `déclenché : ${triggers[0].reason}` : null,
  ].filter(Boolean).join(" · ");

  return {
    session: { id: s.id, name: s.name, kind: s.kind, origin: s.origin, reason: s.reason, started: iso(s.started_at), ended: iso(s.ended_at), duration_s: Math.round(durationS * 10) / 10 },
    headline,
    clients: clients.n,
    labelled_clients: clients.labelled,
    groups,
    events: byKind,
    deliveries,
    rates_per_s: durationS > 0 ? {
      events: round(s.events / durationS),
      in: round((byKind.in ?? 0) / durationS),
      deliveries: round(deliveries / durationS),
      delivered_bytes: round(types.reduce((a, r) => a + r.delivered_bytes, 0) / durationS),
    } : null,
    top_types: types.slice(0, 10),
    top_senders: senders,
    triggers: triggers.map((t) => ({ event_id: t.id, time: iso(t.t), source: t.source, reason: t.reason })),
    anomalies: {
      wire_delayed: wire.n, wire_max_wait_ms: wire.max, wire_worst_client: wire.worst,
      unsent_packets: unsent.n ?? 0, dropped_events: dropped, watch_batches: watchBatches,
      shed: [...new Set(shed)], large_messages: large, disconnects_by_reason: disconnects,
      clients_without_known_group: unknownMembership, snapshots,
    },
    agents,
    notes,
  };
}

const round = (x: number) => Math.round(x * 10) / 10;

/** Résumé en Markdown, à coller dans une conversation. */
export function summaryMarkdown(sum: Record<string, unknown>): string {
  const s = sum.session as Record<string, unknown>;
  const a = sum.anomalies as Record<string, unknown>;
  const lines: string[] = [];
  lines.push(`# Session Sockpit ${s.id}${s.name ? ` — ${s.name}` : ""}`);
  lines.push("");
  lines.push(`- ${s.kind} (${s.origin})${s.reason ? `, raison : ${s.reason}` : ""}`);
  lines.push(`- du ${s.started} au ${s.ended ?? "(en cours)"} (UTC), ${s.duration_s} s`);
  lines.push(`- ${sum.headline}`);
  lines.push("");
  const notes = sum.notes as string[];
  if (notes.length) {
    lines.push("## À noter", "", ...notes.map((n) => `- ${n}`), "");
  }
  lines.push("## Types les plus lourds (octets livrés)", "", "| sens | type | messages | octets | livraisons | octets livrés |", "| --- | --- | --- | --- | --- | --- |");
  for (const t of sum.top_types as { dir: string; ev: string; n: number; bytes: number; deliveries: number; delivered_bytes: number }[]) {
    lines.push(`| ${t.dir} | ${t.ev} | ${t.n} | ${t.bytes} | ${t.deliveries} | ${t.delivered_bytes} |`);
  }
  lines.push("", "## Plus gros émetteurs", "", "| client | nom | messages | octets |", "| --- | --- | --- | --- |");
  for (const t of sum.top_senders as { sid: string; label: string | null; messages: number; bytes: number }[]) {
    lines.push(`| ${t.sid} | ${t.label ?? ""} | ${t.messages} | ${t.bytes} |`);
  }
  const triggers = sum.triggers as { time: string; source: string; reason: string }[];
  if (triggers.length) {
    lines.push("", "## Déclenchements", "", ...triggers.map((t) => `- ${t.time} — ${t.source} : ${t.reason}`));
  }
  lines.push("", "## Anomalies", "", "```json", JSON.stringify(a, null, 2), "```", "");
  return lines.join("\n");
}
