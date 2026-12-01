/**
 * Requêtes prédéfinies sur les sessions : ce qu'une IA (serveur MCP) ou l'API peut demander.
 * Jamais de SQL venu de l'extérieur : seulement des filtres, bornés.
 */

import type { DatabaseSync } from "node:sqlite";
import type { SessionStore } from "./sessions.js";

export class QueryError extends Error {}

const iso = (t: number | null | undefined) => (t == null ? null : new Date(t).toISOString());

/** Une session : numéro, ou "last" (la plus récente). */
export function resolveSession(store: SessionStore, ref: number | string | undefined): number {
  if (ref === undefined || ref === "last" || ref === "") {
    const r = store.db.prepare("SELECT id FROM sessions ORDER BY id DESC LIMIT 1").get() as { id: number } | undefined;
    if (!r) throw new QueryError("aucune session enregistrée");
    return r.id;
  }
  const id = Number(ref);
  if (!Number.isInteger(id) || !store.get(id)) throw new QueryError(`session inconnue : ${ref}`);
  return id;
}

/**
 * Heure : millisecondes depuis 1970, texte ISO, "+12.5" (secondes depuis le début de la session),
 * ou heure du jour "14:02", "14:02:30", "14h02" (fuseau du collecteur, le jour de la session).
 */
export function parseTime(store: SessionStore, sessionId: number, value: string | number): number {
  const s = store.get(sessionId)!;
  if (typeof value === "number") return value < 1e11 ? s.startedAt + value * 1000 : value;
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
  if (Number.isNaN(t)) throw new QueryError(`heure illisible : ${value} (exemples : 2026-12-01T14:02:00Z, 14:02, +12.5)`);
  return t;
}

export function listSessions(store: SessionStore, limit = 20) {
  return store.db.prepare(`SELECT id, name, kind, origin, reason, started, ended, duration_s, recording, events, clients, headline
    FROM session_overview ORDER BY id DESC LIMIT ?`).all(Math.min(Math.max(limit, 1), 200));
}

interface ClientRow { agent: string; ns: string; sid: string; label: string | null; connected_at: number | null; disconnected_at: number | null; disconnect_reason: string | null; unsent: number | null }

/** Clients correspondant à un identifiant ou à un nom lisible. */
function findClients(db: DatabaseSync, sessionId: number, client: string): ClientRow[] {
  return db.prepare(`SELECT agent, ns, sid, label, connected_at, disconnected_at, disconnect_reason, unsent FROM clients
    WHERE session_id = ? AND (sid = ?2 OR label = ?2)`).all(sessionId, client) as unknown as ClientRow[];
}

function ensureDerived(store: SessionStore, sessionId: number) {
  const s = store.get(sessionId)!;
  if (!s.indexed) throw new QueryError("session en cours de conversion (fichier d'une version précédente) : réessayer dans un instant");
  // Session en cours : appartenances et joueurs recalculés à la demande.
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
  /** numéro d'événement : pour la page suivante */
  after?: number;
}

const EVENT_COLUMNS = "id, time, t, agent, kind, ns, sid, ev, bytes, msg_id, cause, sender, targets, excluded, recipients, group_name, wait_ms, packets, unsent, reason, trigger_source, label";

/** Événements filtrés, dans l'ordre, par pages (500 au plus). */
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
    note: more ? "d'autres événements suivent : rappeler avec after = next_after (l'ordre suit t puis id)" : undefined,
  };
}

/** Retire les colonnes vides d'une ligne (réponses plus courtes). */
function compact(r: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === null || v === undefined) continue;
    out[k] = (k === "targets" || k === "excluded") && typeof v === "string" ? JSON.parse(v) : v;
  }
  return out;
}

/** Cause et effets d'un événement : le message entrant qui l'a provoqué, et tout ce que ce message a provoqué. */
export function trace(store: SessionStore, sessionRef: number | string | undefined, eventId: number) {
  const sessionId = resolveSession(store, sessionRef);
  const get = store.db.prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE session_id = ? AND id = ?`);
  const e = get.get(sessionId, eventId) as Record<string, unknown> | undefined;
  if (!e) throw new QueryError(`événement ${eventId} absent de la session ${sessionId}`);
  let origin: Record<string, unknown> | undefined;
  if (e.kind === "in" && e.msg_id != null) origin = e;
  else if (e.cause != null) {
    origin = store.db.prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE session_id = ? AND agent = ? AND msg_id = ?`).get(sessionId, e.agent as string, e.cause as number) as Record<string, unknown> | undefined;
  }
  const effects = origin
    ? (store.db.prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE session_id = ? AND agent = ? AND cause = ? ORDER BY t, id LIMIT 500`)
        .all(sessionId, origin.agent as string, origin.msg_id as number) as Record<string, unknown>[])
    : [];
  const notes: string[] = [];
  if (e.kind !== "in" && e.cause == null) {
    notes.push(e.kind === "bcast" || e.kind === "out" || e.kind === "join" || e.kind === "leave"
      ? "pas de cause enregistrée : envoi fait hors du traitement d'un message (minuterie, tick du serveur, connexion) ou lien cause → effet coupé par le plafond de coût"
      : "cette sorte d'événement n'a pas de cause");
  } else if (e.cause != null && !origin) {
    notes.push("le message entrant qui l'a provoqué est antérieur au début de la session");
  }
  if (origin && effects.length === 0) notes.push("ce message entrant n'a provoqué aucun envoi ni changement de groupe");
  return { session: sessionId, event: compact(e), cause: origin && origin !== e ? compact(origin) : origin === e ? "(c'est lui le message entrant)" : null, effects: effects.map(compact), notes };
}

interface Membership { group_name: string; from_t: number; from_exact: number; to_t: number | null; to_exact: number }

/**
 * « Pourquoi ce client n'a-t-il pas reçu tel message vers telle heure ? » : chaque envoi du
 * message autour de cette heure, et pour chacun, si le client était visé et pourquoi.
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
    return { session: sessionId, verdict: "unknown_client", explanation: [`aucun client « ${args.client} » dans la session ${sessionId} (ni identifiant, ni nom lisible)`], clients_example: some };
  }
  if (found.length > 1) lines.push(`${found.length} connexions correspondent à « ${args.client} » : chacune est examinée`);

  const memberships = db.prepare(`SELECT group_name, from_t, from_exact, to_t, to_exact FROM memberships
    WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? ORDER BY from_t`);
  const groupsAt = (ms: Membership[], t: number) => ms.filter((m) => m.from_t <= t && (m.to_t === null || m.to_t > t));
  const leaveCause = db.prepare(`SELECT l.t, l.cause, c.sid AS by_sid, c.ev AS by_ev, c.id AS by_event FROM events l
    LEFT JOIN events c ON c.session_id = l.session_id AND c.agent = l.agent AND c.msg_id = l.cause
    WHERE l.session_id = ? AND l.agent = ? AND l.ns = ? AND l.sid = ? AND l.group_name = ? AND l.kind = 'leave' AND l.t = ?`);

  const results: Record<string, unknown>[] = [];
  let verdict = "not_sent";
  const rank: Record<string, number> = { delivered: 6, delivered_late: 5, excluded: 4, not_targeted: 3, disconnected: 3, unknown_membership: 2, not_sent: 1 };
  const setVerdict = (v: string) => { if ((rank[v] ?? 0) > (rank[verdict] ?? 0)) verdict = v; };

  for (const c of found) {
    const who = c.label ? `${c.sid} (${c.label})` : c.sid;
    const ms = memberships.all(sessionId, c.agent, c.ns, c.sid) as unknown as Membership[];
    const connectedAtT = (t: number) => (c.connected_at === null || c.connected_at <= t) && (c.disconnected_at === null || c.disconnected_at > t);
    if (c.disconnected_at !== null && c.disconnected_at <= t1) lines.push(`${who} s'est déconnecté à ${iso(c.disconnected_at)} (${c.disconnect_reason ?? "raison inconnue"})${c.unsent ? `, ${c.unsent} paquet(s) jamais écrits` : ""}`);
    if (c.connected_at !== null && c.connected_at >= t0) lines.push(`${who} s'est connecté à ${iso(c.connected_at)}`);
    const known = ms.length > 0;
    const g = groupsAt(ms, at);
    lines.push(known
      ? `groupes de ${who} à ${iso(at)} : ${g.length ? g.map((m) => m.group_name + (m.from_exact ? "" : " (entrée non vue)")).join(", ") : "aucun"}`
      : `groupes de ${who} inconnus : aucun instantané ni entrée dans un groupe enregistré pour ce client`);
    for (const m of ms) {
      if (m.to_t !== null && m.to_exact && m.to_t >= t0 && m.to_t <= t1) {
        const l = leaveCause.get(sessionId, c.agent, c.ns, c.sid, m.group_name, m.to_t) as { by_sid: string | null; by_ev: string | null; by_event: number | null; cause: number | null } | undefined;
        const why = l?.by_ev ? ` — provoqué par le message « ${l.by_ev} » de ${l.by_sid} (événement ${l.by_event})` : l ? "" : " (déconnexion)";
        lines.push(`${who} a quitté ${m.group_name} à ${iso(m.to_t)}${why}`);
      }
      if (m.from_exact && m.from_t >= t0 && m.from_t <= t1) lines.push(`${who} est entré dans ${m.group_name} à ${iso(m.from_t)}`);
    }

    const evClause = args.ev ? "AND ev = ?" : "";
    const evArgs = args.ev ? [args.ev] : [];
    const direct = db.prepare(`SELECT id, t, ev, bytes FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND kind = 'out' AND sid = ? AND t BETWEEN ? AND ? ${evClause} ORDER BY t LIMIT 50`)
      .all(sessionId, c.agent, c.ns, c.sid, t0, t1, ...evArgs) as { id: number; t: number; ev: string; bytes: number }[];
    for (const d of direct) {
      results.push({ event_id: d.id, time: iso(d.t), kind: "out", ev: d.ev, client: c.sid, status: "delivered", detail: "envoi direct à ce client" });
      setVerdict("delivered");
    }
    const bcasts = db.prepare(`SELECT id, t, ev, sender, targets, excluded, recipients FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND kind = 'bcast'
      AND t BETWEEN ? AND ? ${evClause} ORDER BY t LIMIT 200`).all(sessionId, c.agent, c.ns, t0, t1, ...evArgs) as { id: number; t: number; ev: string; sender: string; targets: string; excluded: string; recipients: number }[];
    let skipped = 0;
    for (const b of bcasts) {
      const targets = JSON.parse(b.targets) as string[];
      const excluded = JSON.parse(b.excluded) as string[];
      const mine = groupsAt(ms, b.t).map((m) => m.group_name);
      const base = { event_id: b.id, time: iso(b.t), kind: "bcast", ev: b.ev, client: c.sid, targets: targets.length ? targets : "(tout l'espace)", excluded, recipients: b.recipients, sender: b.sender };
      let status: string;
      let detail: string;
      if (!connectedAtT(b.t)) {
        status = "disconnected";
        detail = c.disconnected_at !== null && c.disconnected_at <= b.t ? "client déjà déconnecté" : "client pas encore connecté";
      } else if (excluded.includes(c.sid) || excluded.some((x) => mine.includes(x))) {
        status = "excluded";
        detail = excluded.includes(c.sid) ? (b.sender === c.sid ? "exclu : c'est lui l'émetteur (socket.to(...) exclut l'émetteur)" : "exclu nommément par l'envoi") : `exclu par le groupe ${excluded.find((x) => mine.includes(x))}`;
      } else if (targets.length === 0 || targets.includes(c.sid) || targets.some((t) => mine.includes(t))) {
        status = "delivered";
        detail = targets.length === 0 ? "diffusion à tout l'espace" : targets.includes(c.sid) ? "visé directement" : `membre de ${targets.filter((t) => mine.includes(t)).join(", ")}`;
      } else if (!known) {
        status = "unknown_membership";
        detail = "visait des groupes ; ceux du client sont inconnus";
      } else {
        status = "not_targeted";
        detail = `visait ${targets.join(", ")} ; le client était dans ${mine.length ? mine.join(", ") : "aucun groupe"}`;
      }
      setVerdict(status);
      // Les diffusions qui ne le concernent pas sont nombreuses : on n'en garde que quelques-unes.
      if (status === "not_targeted" && args.ev === undefined) { skipped++; continue; }
      if (results.length < 60) results.push({ ...base, status, detail });
      else skipped++;
    }
    if (skipped) lines.push(`${skipped} autre(s) diffusion(s) dans la fenêtre ne visaient pas ce client (ou au-delà de 60 lignes)`);

    const wire = db.prepare("SELECT t, wait_ms, packets FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? AND kind = 'wire' AND t BETWEEN ? AND ? ORDER BY t")
      .all(sessionId, c.agent, c.ns, c.sid, t0 - 5000, t1 + 5000) as { t: number; wait_ms: number; packets: number }[];
    if (wire.length) {
      lines.push(`écriture sur le réseau retardée pour ce client : ${wire.map((x) => `${iso(x.t)} (${Math.round(x.wait_ms)} ms, ${x.packets} paquets)`).join(" ; ")} — client lent ou réseau saturé`);
      if (verdict === "delivered") verdict = "delivered_late";
    }
  }

  if (results.length === 0) {
    if (args.ev) {
      const near = db.prepare(`SELECT
          (SELECT max(t) FROM events WHERE session_id = ?1 AND ev = ?2 AND kind IN ('out', 'bcast') AND t < ?3) AS before,
          (SELECT min(t) FROM events WHERE session_id = ?1 AND ev = ?2 AND kind IN ('out', 'bcast') AND t > ?4) AS after,
          (SELECT count(*) FROM events WHERE session_id = ?1 AND ev = ?2 AND kind IN ('out', 'bcast')) AS total`).get(sessionId, args.ev, t0, t1) as { before: number | null; after: number | null; total: number };
      lines.push(near.total === 0
        ? `« ${args.ev} » n'a jamais été envoyé pendant la session (vérifier le nom exact : query_events ou bandwidth)`
        : `aucun envoi de « ${args.ev} » dans la fenêtre ; le plus proche avant : ${iso(near.before) ?? "aucun"}, après : ${iso(near.after) ?? "aucun"}`);
      const counted = db.prepare("SELECT sum(n) AS n FROM counters WHERE session_id = ? AND ev = ? AND dir IN ('out', 'bcast') AND t_to >= ? AND t_from <= ?").get(sessionId, args.ev, t0, t1) as { n: number | null };
      if (counted.n) lines.push(`mais les compteurs en comptent ${counted.n} dans cette fenêtre : le détail manque (module en veille ou événements perdus)`);
    } else {
      lines.push("aucun envoi à ce client dans la fenêtre");
    }
  }

  // Ce qui peut fausser la réponse.
  const caveats: string[] = [];
  const watch = db.prepare("SELECT count(*) AS n FROM batches WHERE session_id = ? AND mode = 'watch' AND at BETWEEN ? AND ?").get(sessionId, t0 - 1000, t1 + 1000) as { n: number };
  if (watch.n) caveats.push("module en veille pendant une partie de la fenêtre : pas de détail par message (compteurs seulement)");
  const dropped = db.prepare("SELECT sum(dropped) AS n FROM batches WHERE session_id = ? AND at BETWEEN ? AND ?").get(sessionId, t0 - 1000, t1 + 1000) as { n: number | null };
  if (dropped.n) caveats.push(`${dropped.n} événement(s) perdus par le module autour de ce moment`);
  const shed = db.prepare("SELECT DISTINCT shed FROM agent_windows WHERE session_id = ? AND shed IS NOT NULL AND t_to >= ? AND t_from <= ?").all(sessionId, t0, t1) as { shed: string }[];
  if (shed.length) caveats.push(`plafond de coût atteint : ${[...new Set(shed.flatMap((r) => JSON.parse(r.shed) as string[]))].join(", ")} non suivi(s) à ce moment`);
  const s = store.get(sessionId)!;
  if (t1 < s.startedAt || (s.endedAt !== null && t0 > s.endedAt)) caveats.push(`la fenêtre est hors de la session (${iso(s.startedAt)} → ${iso(s.endedAt)})`);
  caveats.push("« reçu » = écrit sur le réseau par le serveur (le client peut l'avoir perdu ensuite) ; destinataires reconstitués à partir des groupes");

  const VERDICT: Record<string, string> = {
    delivered: "reçu (écrit sur le réseau)",
    delivered_late: "reçu, mais en retard (écriture sur le réseau retardée)",
    excluded: "pas reçu : exclu de l'envoi",
    not_targeted: "pas reçu : le client n'était pas dans les groupes visés",
    disconnected: "pas reçu : client déconnecté",
    unknown_membership: "indéterminé : groupes du client inconnus",
    not_sent: "pas reçu : rien n'a été envoyé dans la fenêtre",
  };
  return { session: sessionId, client: args.client, ev: args.ev ?? null, at: iso(at), window, verdict, verdict_text: VERDICT[verdict], explanation: lines, sends: results, caveats };
}

/** Trafic par type (totaux, débit) ; avec `ev`, aussi seconde par seconde. */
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
  const seconds = span(store.db);
  const types = store.db.prepare(`SELECT kind AS dir, coalesce(ev, '(sans nom)') AS ev, count(*) AS n, coalesce(sum(bytes), 0) AS bytes,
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
    note: counters.n ? "détail par message ; la table counters (SQL) couvre aussi les périodes en veille" : undefined,
  };
}

/** Écarts entre deux sessions : débit par type, joueurs, anomalies. */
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
      type: k, a_per_s: pa, b_per_s: pb, change: pa ? `${Math.round(((pb - pa) / pa) * 100)} %` : pb ? "nouveau" : "0",
      a_delivered_bytes_per_s: x?.delivered_bytes_per_s ?? 0, b_delivered_bytes_per_s: y?.delivered_bytes_per_s ?? 0,
    };
  }).sort((p, q) => Math.abs(q.b_delivered_bytes_per_s - q.a_delivered_bytes_per_s) - Math.abs(p.b_delivered_bytes_per_s - p.a_delivered_bytes_per_s));
  return {
    a: { id: ida, headline: sa.headline, clients: sa.clients, groups: sa.groups, rates_per_s: sa.rates_per_s, anomalies: sa.anomalies },
    b: { id: idb, headline: sb.headline, clients: sb.clients, groups: sb.groups, rates_per_s: sb.rates_per_s, anomalies: sb.anomalies },
    types: rows.slice(0, 50),
    note: "types classés par écart de débit en octets livrés ; les débits sont par seconde, pour comparer des sessions de durées différentes",
  };
}

/** Un client : connexion, groupes au fil du temps, messages envoyés et reçus. */
export function clientInfo(store: SessionStore, args: { session?: number | string; client: string }) {
  const sessionId = resolveSession(store, args.session);
  ensureDerived(store, sessionId);
  const found = findClients(store.db, sessionId, args.client);
  if (!found.length) throw new QueryError(`aucun client « ${args.client} » dans la session ${sessionId}`);
  return {
    session: sessionId,
    clients: found.map((c) => {
      const ms = store.db.prepare("SELECT group_name, from_t, from_exact, to_t, to_exact FROM memberships WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? ORDER BY from_t")
        .all(sessionId, c.agent, c.ns, c.sid) as unknown as Membership[];
      const sent = store.db.prepare("SELECT coalesce(ev, '(sans nom)') AS ev, count(*) AS n, sum(bytes) AS bytes FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? AND kind = 'in' GROUP BY ev ORDER BY n DESC LIMIT 30")
        .all(sessionId, c.agent, c.ns, c.sid);
      const direct = store.db.prepare("SELECT coalesce(ev, '(sans nom)') AS ev, count(*) AS n FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? AND kind = 'out' GROUP BY ev ORDER BY n DESC LIMIT 30")
        .all(sessionId, c.agent, c.ns, c.sid);
      const wire = store.db.prepare("SELECT count(*) AS n, max(wait_ms) AS max FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? AND kind = 'wire'")
        .get(sessionId, c.agent, c.ns, c.sid);
      return {
        agent: c.agent, ns: c.ns, sid: c.sid, label: c.label,
        connected_at: iso(c.connected_at) ?? "avant le début de la session", disconnected_at: iso(c.disconnected_at),
        disconnect_reason: c.disconnect_reason, unsent: c.unsent,
        groups: ms.map((m) => ({ group: m.group_name, from: iso(m.from_t), from_exact: !!m.from_exact, to: iso(m.to_t), to_exact: !!m.to_exact })),
        sent_by_type: sent, direct_received_by_type: direct, delayed_writes: wire,
      };
    }),
  };
}
