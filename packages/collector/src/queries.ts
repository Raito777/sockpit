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
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new QueryError(`heure illisible : ${value}`);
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
  if (Number.isNaN(t)) throw new QueryError(`heure illisible : ${value} (exemples : 2026-12-01T14:02:00Z, 14:02, +12.5)`);
  return t;
}

/** Mo, une décimale. */
const mb = (bytes: number) => Math.round(bytes / 104_857.6) / 10;

export function listSessions(store: SessionStore, limit = 20) {
  const bytes = new Map(store.list().map((x) => [x.id, x.bytes]));
  const rows = store.db.prepare(`SELECT id, name, kind, origin, reason, started, ended, duration_s, recording, events, clients, headline
    FROM session_overview ORDER BY id DESC LIMIT ?`).all(Math.min(Math.max(limit, 1), 200)) as { id: number }[];
  // Taille estimée de chaque session dans le fichier (part de la place utilisée, au prorata des événements).
  return rows.map((r) => ({ ...r, size_mb: mb(bytes.get(r.id) ?? 0) }));
}

/** Taille du fichier des sessions, en Mo. */
export function storageSummary(store: SessionStore) {
  const s = store.storage();
  return { file_mb: mb(s.fileBytes), free_mb: mb(s.freeBytes) };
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
    ? (store.db.prepare(`SELECT ${EVENT_COLUMNS} FROM events INDEXED BY events_by_cause WHERE session_id = ? AND agent = ? AND cause = ? ORDER BY t, id LIMIT 500`)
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

const STATUS_RANK: Record<string, number> = { delivered: 7, delivered_late: 6, never_written: 5, excluded: 4, not_targeted: 3, disconnected: 3, unknown_membership: 2, not_sent: 1 };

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
  /** sortie d'un groupe et le message qui l'a provoquée */
  const leaveCause = db.prepare(`SELECT l.id, l.cause, c.sid AS by_sid, c.ev AS by_ev, c.id AS by_event FROM events l
    LEFT JOIN events c ON c.session_id = l.session_id AND c.agent = l.agent AND c.msg_id = l.cause
    WHERE l.session_id = ? AND l.agent = ? AND l.ns = ? AND l.sid = ? AND l.group_name = ? AND l.kind = 'leave' AND l.t = ?`);
  const causeOf = db.prepare("SELECT sid, ev FROM events WHERE session_id = ? AND agent = ? AND msg_id = ?");
  const describeExit = (agent: string, ns: string, sid: string, m: Membership, disconnectedAt: number | null): string => {
    if (m.to_t === disconnectedAt) return `sorti de ${m.group_name} à sa déconnexion, ${iso(m.to_t)}`;
    if (!m.to_exact) return `sorti de ${m.group_name} au plus tard à ${iso(m.to_t)} (sortie non vue, constatée par un instantané)`;
    const l = leaveCause.get(sessionId, agent, ns, sid, m.group_name, m.to_t!) as { id: number; by_sid: string | null; by_ev: string | null; by_event: number | null; cause: number | null } | undefined;
    if (!l) return `sorti de ${m.group_name} à ${iso(m.to_t)} (déconnexion)`;
    const by = l.by_ev ? ` — provoqué par le traitement du message « ${l.by_ev} » de ${l.by_sid === sid ? "ce client lui-même" : l.by_sid} (événement ${l.by_event})` : l.cause == null ? " — hors du traitement d'un message (minuterie, autre code du serveur)" : "";
    return `a quitté ${m.group_name} à ${iso(m.to_t)} (événement ${l.id})${by}`;
  };

  const results: Record<string, unknown>[] = [];
  let skipped = 0;

  for (const c of found) {
    const who = c.label ? `${c.sid} (${c.label})` : c.sid;
    const ms = memberships.all(sessionId, c.agent, c.ns, c.sid) as unknown as Membership[];
    const ownGroups = new Set(ms.map((m) => m.group_name));
    const connectedAtT = (t: number) => (c.connected_at === null || c.connected_at <= t) && (c.disconnected_at === null || c.disconnected_at > t);
    if (c.disconnected_at !== null && c.disconnected_at <= t1) lines.push(`${who} s'est déconnecté à ${iso(c.disconnected_at)} (${c.disconnect_reason ?? "raison inconnue"})${c.unsent ? `, ${c.unsent} paquet(s) jamais écrits sur le réseau (restés dans sa file d'envoi)` : ""}`);
    if (c.connected_at !== null && c.connected_at >= t0) lines.push(`${who} s'est connecté à ${iso(c.connected_at)}`);
    const known = ms.length > 0;
    const g = groupsAt(ms, at);
    lines.push(known
      ? `groupes de ${who} à ${iso(at)} : ${g.length ? g.map((m) => m.group_name + (m.from_exact ? "" : " (entrée non vue)")).join(", ") : "aucun"}`
      : `groupes de ${who} inconnus : aucun instantané ni entrée dans un groupe enregistré pour ce client`);
    // Sorties de groupe : la dernière avant ce moment pour chaque groupe quitté, et celles de la fenêtre.
    const current = new Set(g.map((m) => m.group_name));
    for (const group of ownGroups) {
      const exits = ms.filter((m) => m.group_name === group && m.to_t !== null && m.to_t <= t1);
      const last = exits.filter((m) => m.to_t! <= at).at(-1);
      if (last && !current.has(group)) lines.push(`${who} ${describeExit(c.agent, c.ns, c.sid, last, c.disconnected_at)}`);
      for (const m of exits) if (m !== last && m.to_t! >= t0) lines.push(`${who} ${describeExit(c.agent, c.ns, c.sid, m, c.disconnected_at)}`);
      for (const m of ms) if (m.group_name === group && m.from_exact && m.from_t >= t0 && m.from_t <= t1) lines.push(`${who} est entré dans ${group} à ${iso(m.from_t)}`);
    }

    // Paquets jamais écrits : les derniers envois à ce client avant son départ.
    const neverWritten = new Set<number>();
    if (c.unsent && c.disconnected_at !== null) {
      const last = db.prepare(`SELECT event_id, t FROM deliveries WHERE session_id = ? AND agent = ? AND ns = ? AND recipient = ? AND t <= ? AND t >= ?
        ORDER BY t DESC LIMIT ?`).all(sessionId, c.agent, c.ns, c.sid, c.disconnected_at, c.disconnected_at - 300_000, c.unsent) as { event_id: number; t: number }[];
      for (const r of last) neverWritten.add(r.event_id);
      if (last.length) lines.push(`les ${last.length} dernier(s) envoi(s) à ${who} avant son départ, depuis ${iso(last.at(-1)!.t)}, ne sont jamais partis : client qui ne lisait plus (lent ou bloqué)`);
    }

    const evClause = args.ev ? "AND ev = ?" : "";
    const evArgs = args.ev ? [args.ev] : [];
    const direct = db.prepare(`SELECT id, t, ev, bytes FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND kind = 'out' AND sid = ? AND t BETWEEN ? AND ? ${evClause} ORDER BY t LIMIT 100`)
      .all(sessionId, c.agent, c.ns, c.sid, t0, t1, ...evArgs) as { id: number; t: number; ev: string; bytes: number }[];
    for (const d of direct) {
      const unsent = neverWritten.has(d.id);
      results.push({ event_id: d.id, time: iso(d.t), kind: "out", ev: d.ev, bytes: d.bytes, client: c.sid,
        status: unsent ? "never_written" : "delivered", detail: unsent ? "envoi direct, resté dans la file d'envoi : jamais écrit sur le réseau" : "envoi direct à ce client" });
    }
    const bcasts = db.prepare(`SELECT id, t, ev, sender, targets, excluded, recipients, cause FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND kind = 'bcast'
      AND t BETWEEN ? AND ? ${evClause} ORDER BY t LIMIT 2000`).all(sessionId, c.agent, c.ns, t0, t1, ...evArgs) as { id: number; t: number; ev: string; sender: string; targets: string; excluded: string; recipients: number; cause: number | null }[];
    for (const b of bcasts) {
      const targets = JSON.parse(b.targets) as string[];
      const excluded = JSON.parse(b.excluded) as string[];
      const mine = groupsAt(ms, b.t).map((m) => m.group_name);
      const base = { event_id: b.id, time: iso(b.t), kind: "bcast", ev: b.ev, client: c.sid, targets: targets.length ? targets : "(tout l'espace)", excluded, recipients: b.recipients, sender: b.sender, cause: b.cause };
      let status: string;
      let detail: string;
      if (!connectedAtT(b.t)) {
        status = "disconnected";
        detail = c.disconnected_at !== null && c.disconnected_at <= b.t ? "client déjà déconnecté" : "client pas encore connecté";
      } else if (excluded.includes(c.sid)) {
        status = "excluded";
        const origin = b.cause != null ? (causeOf.get(sessionId, c.agent, b.cause) as { sid: string; ev: string } | undefined) : undefined;
        detail = origin?.sid === c.sid
          ? `exclu : envoi fait en réponse à son propre message « ${origin.ev} » (socket.to(...) exclut l'émetteur), comportement normal`
          : b.sender === c.sid && b.cause == null
            ? "exclu nommément par l'envoi (except) : ce n'est pas une réponse à un message de ce client (aucune cause), donc pas l'exclusion habituelle de l'émetteur ; Sockpit l'affiche comme émetteur parce qu'un seul client était exclu"
            : "exclu nommément par l'envoi (except)";
      } else if (excluded.some((x) => mine.includes(x))) {
        status = "excluded";
        detail = `exclu parce qu'il était dans le groupe exclu ${excluded.find((x) => mine.includes(x))}`;
      } else if (targets.length === 0 || targets.includes(c.sid) || targets.some((t) => mine.includes(t))) {
        status = neverWritten.has(b.id) ? "never_written" : "delivered";
        detail = targets.length === 0 ? "diffusion à tout l'espace" : targets.includes(c.sid) ? "visé directement" : `membre de ${targets.filter((t) => mine.includes(t)).join(", ")}`;
        if (status === "never_written") detail += " ; resté dans la file d'envoi : jamais écrit sur le réseau";
      } else if (!known) {
        status = "unknown_membership";
        detail = "visait des groupes ; ceux du client sont inconnus";
      } else {
        status = "not_targeted";
        const former = targets.filter((t) => ownGroups.has(t));
        if (former.length === 0) { skipped++; continue; } // diffusion vers d'autres groupes : sans rapport
        const m = ms.filter((x) => former.includes(x.group_name) && x.to_t !== null && x.to_t <= b.t).at(-1);
        detail = m
          ? `visait ${former.join(", ")}, dont le client était sorti à ${iso(m.to_t)}`
          : `visait ${former.join(", ")}, où le client n'était pas encore entré`;
      }
      results.push({ ...base, status, detail });
    }

    const wire = db.prepare("SELECT t, wait_ms, packets FROM events WHERE session_id = ? AND agent = ? AND ns = ? AND sid = ? AND kind = 'wire' AND t BETWEEN ? AND ? ORDER BY t")
      .all(sessionId, c.agent, c.ns, c.sid, t0 - 5000, t1 + 5000) as { t: number; wait_ms: number; packets: number }[];
    if (wire.length) {
      lines.push(`écriture sur le réseau retardée pour ce client : ${wire.slice(0, 10).map((x) => `${iso(x.t)} (${Math.round(x.wait_ms)} ms, ${x.packets} paquets)`).join(" ; ")} — client lent ou réseau saturé`);
      for (const r of results) if (r.status === "delivered") r.status = "delivered_late";
    }
  }
  if (skipped) lines.push(`${skipped} autre(s) diffusion(s) dans la fenêtre visaient des groupes où ce client n'a jamais été : sans rapport, non listées`);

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

  // Verdict : le meilleur sort parmi les envois examinés ; les plus parlants en premier.
  let verdict = "not_sent";
  for (const r of results) if ((STATUS_RANK[r.status as string] ?? 0) > (STATUS_RANK[verdict] ?? 0)) verdict = r.status as string;
  results.sort((x, y) => (STATUS_RANK[y.status as string] ?? 0) - (STATUS_RANK[x.status as string] ?? 0) || String(x.time).localeCompare(String(y.time)));
  const shown = results.slice(0, 60);
  if (results.length > shown.length) lines.push(`${results.length - shown.length} envoi(s) de plus non listés (réduire window_s ou préciser ev)`);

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
    never_written: "pas reçu : envoyé, mais resté dans la file d'envoi du serveur (client qui ne lisait plus), jamais écrit sur le réseau",
    excluded: "pas reçu : exclu de l'envoi",
    not_targeted: "pas reçu : le client n'était pas (ou plus) dans les groupes visés",
    disconnected: "pas reçu : client déconnecté",
    unknown_membership: "indéterminé : groupes du client inconnus",
    not_sent: "pas reçu : rien n'a été envoyé dans la fenêtre",
  };
  return { session: sessionId, client: args.client, ev: args.ev ?? null, at: iso(at), window, verdict, verdict_text: VERDICT[verdict], explanation: lines, sends: shown, caveats };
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
  // Toute la session, sans filtre : les totaux du résumé, déjà calculés.
  const sum = args.ev === undefined && args.from === undefined && args.to === undefined && s.endedAt !== null ? store.summary(sessionId) : undefined;
  if (sum && Array.isArray(sum.all_types)) {
    const seconds = Math.max(1, (sum.session as { duration_s: number }).duration_s);
    const all = sum.all_types as { n: number; delivered_bytes: number }[];
    return {
      session: sessionId, seconds,
      types: all.slice(0, 100).map((r) => ({ ...r, per_s: Math.round((r.n / seconds) * 10) / 10, delivered_bytes_per_s: Math.round(r.delivered_bytes / seconds) })),
      note: "totaux de toute la session ; avec ev, from ou to : détail et série seconde par seconde",
    };
  }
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
