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

interface Activity { agent: string; ns: string; sid: string; first: number; last: number; messagesIn: number; bytesIn: number }

/** Reconstitue `memberships` et `clients` d'une session (remplace ce qui existait). */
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

/** Au-delà de cette taille, un message est signalé comme gros dans le résumé. */
const BIG_MESSAGE = 100 * 1024;

/**
 * Calcule appartenances, joueurs et résumé d'une session en un seul passage sur ses événements
 * (la session entière peut compter plus d'un million d'événements). Renvoie le résumé.
 */
const key = (agent: string, ns: string, sid: string) => `${agent}\u0000${ns}\u0000${sid}`;

/**
 * Totaux d'une session, tenus à jour événement par événement : à l'écriture des lots (la fin de
 * session n'a plus rien à relire), ou en relisant la table `events` (après un redémarrage).
 */
export class Aggregate {
  readonly activity = new Map<string, Activity>();
  readonly byKind: Record<string, number> = {};
  readonly types = new Map<string, { dir: string; ev: string; n: number; bytes: number; deliveries: number; delivered_bytes: number }>();
  /** octets reçus directement (out) par client */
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
        const ev = row.ev ?? "(sans nom)";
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

  /** Relit la table `events` d'une session (lignes en tableaux : 3 à 4 fois plus rapide que des objets). */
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
 * Calcule appartenances, joueurs et résumé d'une session. Avec `agg` (totaux tenus pendant
 * l'enregistrement), sans relire les événements. Renvoie le résumé.
 */
export function deriveSession(db: DatabaseSync, sessionId: number, agg: Aggregate = Aggregate.scan(db, sessionId)): Record<string, unknown> {
  const s = db.prepare("SELECT id, name, kind, origin, reason, started_at, ended_at, events FROM sessions WHERE id = ?").get(sessionId) as {
    id: number; name: string; kind: string; origin: string; reason: string | null; started_at: number; ended_at: number | null; events: number;
  };
  const { activity, byKind, types, direct, disconnects, wireN, wireMax, wireWorst, unsentN, unsentClients, large, big, last } = agg;
  const triggers = (db.prepare("SELECT id, t, trigger_source, reason FROM events WHERE session_id = ? AND kind = 'trigger' ORDER BY t").all(sessionId) as
    { id: number; t: number; trigger_source: string; reason: string }[]).map((r) => ({ event_id: r.id, time: iso(r.t), source: r.trigger_source, reason: r.reason }));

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

  // Joueurs toujours connectés mais sortis de tous leurs groupes (ils ne reçoivent plus les diffusions).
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
  if (triggers.length) notes.push(`${triggers.length} déclenchement(s), le premier à ${triggers[0].time} : ${triggers[0].source} — ${triggers[0].reason}`);
  for (const a of silent) {
    const fatal = triggers.some((t) => (t.source === "error" || t.source === "rejection") && Date.parse(t.time!) <= a.last_t + 1000);
    notes.push(`le module ${a.agent} n'envoie plus rien après ${iso(a.last_t)}, ${Math.round((s.ended_at! - a.last_t) / 1000)} s avant la fin de la session${fatal ? " : le processus du jeu s'est probablement arrêté sur l'erreur" : " : processus du jeu arrêté, ou réseau coupé"}`);
  }
  for (const g of groupless.slice(0, 10)) notes.push(`${g.label ?? g.sid} est toujours connecté mais n'est plus dans aucun groupe depuis ${g.since} (sorti de ${g.last_group}) : il ne reçoit plus les diffusions`);
  if (groupless.length > 10) notes.push(`${groupless.length - 10} autre(s) joueur(s) sans groupe`);
  const heavy = recipients[0];
  if (heavy && heavy.share_of_delivered_bytes >= 25 && clientCount > 2) {
    notes.push(`${heavy.label ?? heavy.sid} reçoit à lui seul ${heavy.share_of_delivered_bytes} % des octets livrés (${heavy.messages} envois directs, surtout « ${heavy.main_type} »${heavy.big_messages ? `, dont ${heavy.big_messages} de plus de 100 Ko` : ""})`);
  }
  if (unsentN) notes.push(`${unsentN} paquet(s) jamais écrits sur le réseau, chez ${unsentClients} client(s) parti(s) : client qui ne lisait plus (une écriture bloquée jusqu'au départ n'apparaît pas comme « wire »)`);
  if (wireN) notes.push(`${wireN} écriture(s) sur le réseau retardée(s), jusqu'à ${Math.round(wireMax ?? 0)} ms (client le plus touché : ${wireWorst})`);
  if (dropped) notes.push(`${dropped} événement(s) perdus par le module : le détail est incomplet`);
  if (watchBatches) notes.push(`${watchBatches} lot(s) en veille : périodes sans détail par message (compteurs seulement)`);
  if (shed.length) notes.push(`plafond de coût atteint : ${[...new Set(shed)].join(", ")} coupé(s) par moments`);
  if (big) notes.push(`${big} message(s) de plus de 100 Ko${large ? `, dont ${large} de plus de 512 Kio (seuil de déclenchement du module)` : ""}`);
  if (snapshots === 0 && unknownMembership > 0) notes.push("aucun instantané : les groupes des joueurs ne sont connus que par leurs entrées et sorties vues");
  else if (unknownMembership > 0) notes.push(`${unknownMembership} joueur(s) dont les groupes sont inconnus`);
  if (overlaps.length) notes.push(`recouvre la session ${overlaps.map((o) => `${o.id} (${o.kind})`).join(", ")} : une partie des événements y est aussi`);

  const top = typeList[0];
  const headline = [
    `${Math.round(durationS)} s`, `${clientCount} joueur(s)`, `${groups} groupe(s)`, `${s.events} événements`,
    top ? `type le plus lourd : ${top.dir} ${top.ev}` : null,
    triggers.length ? `déclenché : ${triggers[0].reason}` : null,
    groupless.length ? `${groupless.length} joueur(s) sans groupe` : null,
    unsentN ? `${unsentN} paquet(s) jamais écrits` : null,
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
  lines.push("", "## Plus gros destinataires (envois directs)", "", "| client | nom | envois | octets | part des octets livrés | type principal |", "| --- | --- | --- | --- | --- | --- |");
  for (const t of (sum.top_direct_recipients ?? []) as { sid: string; label: string | null; messages: number; bytes: number; share_of_delivered_bytes: number; main_type: string | null }[]) {
    lines.push(`| ${t.sid} | ${t.label ?? ""} | ${t.messages} | ${t.bytes} | ${t.share_of_delivered_bytes} % | ${t.main_type ?? ""} |`);
  }
  const triggers = sum.triggers as { time: string; source: string; reason: string }[];
  if (triggers.length) {
    lines.push("", "## Déclenchements", "", ...triggers.map((t) => `- ${t.time} — ${t.source} : ${t.reason}`));
  }
  lines.push("", "## Anomalies", "", "```json", JSON.stringify(a, null, 2), "```", "");
  return lines.join("\n");
}
