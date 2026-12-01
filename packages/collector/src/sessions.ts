/**
 * Sessions enregistrées, en SQLite (node:sqlite, sans dépendance).
 *
 * Trois façons d'enregistrer :
 * - « figer » : copier tout ou partie de la boîte noire (les dernières minutes) ;
 * - « enregistrer » : à partir de maintenant, jusqu'à l'arrêt (10 minutes au plus) ;
 * - « déclenchement » : un événement `trigger` du module (erreur, appel du jeu, anomalie, bouton)
 *   enregistre les 30 s qui précèdent et les 30 s qui suivent.
 *
 * Les événements de chaque lot sont rangés une ligne par événement (`events`), avec les compteurs, les
 * instantanés et les agents ; `batches` garde une ligne par lot reçu (veille, pertes). Les lots bruts ne
 * sont pas gardés : la relecture dans la page les reconstitue (`replay`). À la
 * fin d'une session : appartenances aux groupes, joueurs et résumé (`derive.ts`). Le fichier se
 * décrit lui-même (`schema.ts`) : il peut être donné tel quel à une IA.
 */

import { rmSync, statSync } from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Batch, ObsEvent } from "@sockpit/protocol";
import { ADDED_COLUMNS, COLUMNS, DDL, DROPPED_INDEXES, META, README, SCHEMA_VERSION, VIEWS } from "./schema.js";
import { Aggregate, deriveSession } from "./derive.js";

export type SessionKind = "freeze" | "manual" | "trigger";
/** qui a lancé la session : la page ou l'API, le module (déclenchement), une IA (MCP) */
export type SessionOrigin = "user" | "trigger" | "mcp";

export interface SessionInfo {
  id: number;
  name: string;
  kind: SessionKind;
  origin: SessionOrigin;
  /** raison du déclenchement (`source: raison`), pour une session « déclenchement » */
  reason: string | null;
  /** heure de début couverte (ms) */
  startedAt: number;
  /** fin effective ; null tant que l'enregistrement continue */
  endedAt: number | null;
  /** fin prévue (arrêt automatique) */
  until: number | null;
  batches: number;
  events: number;
  /** false : ancienne session dont les événements sont encore en cours de rangement */
  indexed: boolean;
  /**
   * Place occupée dans le fichier (octets), estimée : la place utilisée du fichier répartie entre
   * les sessions selon leur nombre d'événements (événements et index en font l'essentiel).
   */
  bytes: number;
}

/** Taille du fichier des sessions. */
export interface StorageInfo {
  /** fichier SQLite et son journal (WAL), en octets */
  fileBytes: number;
  /** place libre dans le fichier (sessions supprimées), réutilisée par les suivantes */
  freeBytes: number;
}

interface Row {
  id: number; name: string; kind: SessionKind; origin: SessionOrigin; reason: string | null;
  started_at: number; ended_at: number | null; until: number | null; batches: number; events: number; indexed: number;
}

const toInfo = (r: Row, bytesPerEvent: number): SessionInfo => ({
  id: r.id, name: r.name, kind: r.kind, origin: r.origin, reason: r.reason, startedAt: r.started_at, endedAt: r.ended_at,
  until: r.until, batches: r.batches, events: r.events, indexed: r.indexed === 1, bytes: Math.round(r.events * bytesPerEvent),
});

const SESSION_COLUMNS = "id, name, kind, origin, reason, started_at, ended_at, until, batches, events, indexed";

export class SessionStore {
  readonly db: DatabaseSync;
  private readonly st: Record<string, StatementSync>;
  /** transaction ouverte par l'écriture des lots, validée au plus tard après `commitMs` */
  private open = false;
  /** fichier d'une version précédente : `batches.body` (lots bruts) existe encore, le temps de la conversion */
  private hasBody: boolean;
  /** totaux des sessions créées depuis le lancement, tenus à jour à chaque lot */
  private readonly aggregates = new Map<number, Aggregate>();
  private commitTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * `path` : fichier SQLite, ou ":memory:" (tests). Les lots sont validés par paquets, au plus
   * tard après `commitMs` (une validation par lot coûtait le double : les index par client et par
   * type sont réécrits à chaque validation) ; un arrêt brutal perd au plus ce délai.
   */
  constructor(readonly path: string, private readonly commitMs = 1_000) {
    this.db = new DatabaseSync(path);
    // Cache de 64 Mo : les pages des index restent en mémoire pendant un long enregistrement.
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
      old: this.db.prepare("SELECT id FROM sessions WHERE ended_at IS NOT NULL AND ended_at < ?"),
      overflow: this.db.prepare("SELECT id FROM sessions WHERE ended_at IS NOT NULL ORDER BY id DESC LIMIT -1 OFFSET ?"),
      setSummary: this.db.prepare("UPDATE sessions SET summary = ?, derived = 1 WHERE id = ?"),
      getSummary: this.db.prepare("SELECT summary FROM sessions WHERE id = ?"),
      pending: this.db.prepare("SELECT id, indexed_upto FROM sessions WHERE indexed = 0 ORDER BY id LIMIT 1"),
      pendingBatches: this.db.prepare(this.hasBody ? "SELECT rowid, at, body FROM batches WHERE session_id = ? AND rowid > ? ORDER BY rowid LIMIT ?" : "SELECT 1 WHERE 0"),
      progress: this.db.prepare("UPDATE sessions SET indexed_upto = ? WHERE id = ?"),
      fillBatch: this.db.prepare("UPDATE batches SET mode = ?, dropped = ? WHERE rowid = ?"),
      indexedDone: this.db.prepare("UPDATE sessions SET indexed = 1 WHERE id = ?"),
      underived: this.db.prepare("SELECT id FROM sessions WHERE ended_at IS NOT NULL AND indexed = 1 AND derived = 0"),
    };
    // Sessions restées ouvertes à l'arrêt précédent du collecteur : closes à leur dernier lot.
    for (const r of this.st.open.all() as unknown as Row[]) this.finish(r.id, r.until ?? r.started_at);
    // Sessions terminées sans résumé (arrêt brutal pendant le calcul).
    for (const r of this.st.underived.all() as { id: number }[]) this.derive(r.id);
  }

  create(name: string, kind: SessionKind, startedAt: number, until: number | null, reason: string | null = null, origin?: SessionOrigin): SessionInfo {
    this.commit();
    const r = this.st.create.run(name, kind, reason, startedAt, until, origin ?? (kind === "trigger" ? "trigger" : "user"));
    const id = Number(r.lastInsertRowid);
    this.aggregates.set(id, new Aggregate());
    return this.get(id)!;
  }

  /** Un lot : gardé tel quel et rangé (événements, compteurs, instantané). */
  append(id: number, batch: Batch, at: number) {
    this.grouped(() => this.appendOne(id, batch, at));
  }

  /** Plusieurs lots d'un coup (copie de la boîte noire). */
  appendMany(id: number, items: { batch: Batch; at: number }[]) {
    this.grouped(() => {
      for (const { batch, at } of items) this.appendOne(id, batch, at);
    });
  }

  /** Écriture dans la transaction groupée (ouverte au besoin, validée par une minuterie). */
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
      // Échec : tout ce qui n'était pas encore validé est perdu, plutôt qu'à moitié écrit.
      this.open = false;
      clearTimeout(this.commitTimer);
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Valide les lots en attente (avant toute autre écriture, lecture par un autre fichier, ou arrêt). */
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

  /** Range les événements, compteurs, instantané et agent d'un lot. */
  private index(id: number, batch: Batch) {
    const agent = batch.agent.id;
    this.st.agent.run(id, agent, batch.agent.host, batch.agent.pid, batch.agent.lib, batch.t, batch.events.length, batch.dropped, batch.mode === "watch" ? 1 : 0);
    // Par paquets de lignes : un appel par événement coûtait le double au collecteur.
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

  /** Début réellement couvert (premier événement copié), connu après la copie. */
  setStart(id: number, startedAt: number) {
    this.commit();
    this.st.start.run(startedAt, id);
  }

  /** Fin de la session : appartenances, joueurs et résumé calculés. */
  finish(id: number, endedAt: number) {
    this.commit();
    if (this.st.finish.run(endedAt, id).changes === 0) return;
    const s = this.get(id);
    if (s?.indexed) this.derive(id);
  }

  /** Calcule (ou recalcule) appartenances, joueurs et résumé d'une session. */
  derive(id: number) {
    const s = this.get(id);
    if (!s) return;
    const agg = this.aggregates.get(id);
    this.transaction(() => {
      this.st.setSummary.run(JSON.stringify(deriveSession(this.db, id, agg)), id);
    });
    this.aggregates.delete(id);
  }

  /** Résumé : celui calculé à la fin, ou calculé maintenant pour une session en cours. */
  summary(id: number): Record<string, unknown> | undefined {
    const s = this.get(id);
    if (!s) return undefined;
    if (s.endedAt === null) {
      // Session en cours : appartenances et joueurs à jour, sans figer le résumé.
      let sum: Record<string, unknown> = {};
      this.transaction(() => {
        sum = deriveSession(this.db, id, this.aggregates.get(id));
      });
      return sum;
    }
    const r = this.st.getSummary.get(id) as { summary: string | null } | undefined;
    if (r?.summary) return JSON.parse(r.summary) as Record<string, unknown>;
    if (!s.indexed) return { session: { id }, notes: ["session en cours de conversion (fichier d'une version précédente) : réessayer dans un instant"] };
    this.derive(id);
    return this.summary(id);
  }

  /**
   * Conversion des sessions d'une version précédente (lots seulement) : range au plus `maxBatches`
   * lots. Renvoie false quand il n'y a plus rien à convertir.
   */
  backfillStep(maxBatches = 40): boolean {
    const p = this.st.pending.get() as { id: number; indexed_upto: number } | undefined;
    if (!p) {
      // Tout est converti : les lots bruts de l'ancien fichier ne servent plus, place rendue au disque.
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

  /** Taille du fichier, place libre comprise (le fichier ne rétrécit pas quand on supprime une session). */
  storage(): StorageInfo {
    const p = this.st.pages.get() as { pages: number; free: number; size: number };
    let wal = 0;
    if (this.path !== ":memory:") {
      try {
        wal = statSync(`${this.path}-wal`).size;
      } catch {
        // pas de journal
      }
    }
    return { fileBytes: p.pages * p.size + wal, freeBytes: p.free * p.size };
  }

  /** Place utilisée du fichier par événement enregistré (pour estimer la taille de chaque session). */
  private bytesPerEvent(): number {
    const p = this.st.pages.get() as { pages: number; free: number; size: number };
    const n = (this.st.totalEvents.get() as { n: number }).n;
    return n > 0 ? ((p.pages - p.free) * p.size) / n : 0;
  }

  /**
   * Lots au format v1 reconstitués pour la relecture dans la page : par agent, tranches de 100 ms
   * (comme le module), avec instantanés, compteurs et événements perdus. Les événements sont
   * exactement ceux reçus ; seul leur découpage en lots diffère.
   */
  replay(id: number): Batch[] {
    this.commit();
    const agents = new Map((this.db.prepare("SELECT agent, host, pid, lib FROM session_agents WHERE session_id = ?").all(id) as
      { agent: string; host: string; pid: number; lib: string }[]).map((a) => [a.agent, { id: a.agent, host: a.host, pid: a.pid, lib: a.lib }]));
    /** lots par agent et par tranche de 100 ms */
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
    // Événements dans l'ordre : le lot courant de chaque agent sert tant que la tranche ne change pas.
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

  /** Conservation : supprime les sessions terminées avant `before`, et au-delà de `maxSessions`. */
  prune(before: number, maxSessions: number): number {
    const ids = new Set<number>();
    for (const r of this.st.old.all(before) as { id: number }[]) ids.add(r.id);
    for (const r of this.st.overflow.all(maxSessions) as { id: number }[]) ids.add(r.id);
    for (const id of ids) this.delete(id);
    return ids.size;
  }

  /** Fichier SQLite autonome avec une seule session (pour une IA) : mêmes tables, index et vues, description comprise. */
  exportSession(id: number, target: string) {
    const s = this.get(id);
    if (!s) throw new Error("session inconnue");
    if (s.endedAt !== null && s.indexed) this.summary(id); // résumé présent
    this.commit();
    // Base en mémoire (tests) : copiée d'abord dans un fichier pour pouvoir l'attacher.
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
      const tables = ["sessions", "events", "counters", "agent_windows", "session_agents", "snapshots", "clients", "memberships", "batches"];
      out.exec("BEGIN");
      for (const t of tables) {
        const cols = (out.prepare(`SELECT name FROM pragma_table_xinfo('${t}') WHERE hidden = 0`).all() as { name: string }[]).map((c) => c.name).join(", ");
        out.prepare(`INSERT INTO main.${t} (${cols}) SELECT ${cols} FROM src.${t} WHERE ${t === "sessions" ? "id" : "session_id"} = ?`).run(id);
      }
      if (s.endedAt === null) {
        // Session en cours : résumé du moment.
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

/** Crée ou met à jour le schéma d'un fichier, et sa description. */
function migrate(db: DatabaseSync) {
  for (const i of DROPPED_INDEXES) db.exec(`DROP INDEX IF EXISTS ${i}`);
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  const hadSessions = (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get() as { n: number }).n > 0;
  db.exec(DDL);
  for (const c of ADDED_COLUMNS) {
    if (!hasColumn(db, c.table, c.column)) db.exec(`ALTER TABLE ${c.table} ADD COLUMN ${c.ddl}`);
  }
  if (hadSessions && version < 2) {
    // Fichier d'une version précédente : ses sessions n'ont que des lots, à ranger en arrière-plan.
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

/** Lignes par instruction INSERT (21 colonnes chacune : sous la limite de 32 766 paramètres). */
const EVENTS_PER_INSERT = 64;

const insertEvents = (rows: number) => `INSERT INTO events (session_id, t, agent, kind, ns, sid, ev, bytes, msg_id, cause, sender, targets, excluded,
  recipients, group_name, wait_ms, packets, unsent, reason, trigger_source, label) VALUES ${Array(rows).fill(`(${Array(21).fill("?").join(", ")})`).join(", ")}`;

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`SELECT count(*) AS n FROM pragma_table_xinfo('${table}') WHERE name = ?`).get(column) as { n: number }).n > 0;
}

/** L'inverse de `eventRow` : l'événement du format v1 rangé dans une ligne de `events` (sans `session_id`). */
function eventFromRow(r: Param[]): ObsEvent {
  // t, agent, kind, ns, sid, ev, bytes, msg_id, cause, sender, targets, excluded, recipients, group_name,
  // wait_ms, packets, unsent, reason, trigger_source, label
  // Objets construits champ par champ (des millions par session : pas de décomposition `...`).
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
    default: e.source = r[18]; e.reason = r[17];
  }
  return e as unknown as ObsEvent;
}

/** Ce que les totaux d'une session retiennent d'un événement. */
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

/** Une ligne de `events` (sans `session_id`). */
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
    case "trigger": r[17] = e.reason; r[18] = e.source; break;
  }
  return r;
}
