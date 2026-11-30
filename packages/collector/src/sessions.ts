/**
 * Sessions enregistrées, en SQLite (node:sqlite, sans dépendance). Une session garde les lots du
 * module tels quels (format v1, JSON), dans l'ordre d'arrivée : la page les relit comme en direct.
 *
 * Trois façons d'enregistrer :
 * - « figer » : copier tout ou partie de la boîte noire (les dernières minutes) ;
 * - « enregistrer » : à partir de maintenant, jusqu'à l'arrêt (10 minutes au plus) ;
 * - « déclenchement » : un événement `trigger` du module (erreur, appel du jeu, anomalie, bouton)
 *   enregistre les 30 s qui précèdent et les 30 s qui suivent.
 */

import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Batch } from "@sockpit/protocol";

export type SessionKind = "freeze" | "manual" | "trigger";

export interface SessionInfo {
  id: number;
  name: string;
  kind: SessionKind;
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
}

interface Row {
  id: number; name: string; kind: SessionKind; reason: string | null;
  started_at: number; ended_at: number | null; until: number | null; batches: number; events: number;
}

const toInfo = (r: Row): SessionInfo => ({
  id: r.id, name: r.name, kind: r.kind, reason: r.reason, startedAt: r.started_at, endedAt: r.ended_at,
  until: r.until, batches: r.batches, events: r.events,
});

export class SessionStore {
  private readonly db: DatabaseSync;
  private readonly st: Record<string, StatementSync>;

  /** `path` : fichier SQLite, ou ":memory:" (tests). */
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        reason TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        until INTEGER,
        batches INTEGER NOT NULL DEFAULT 0,
        events INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS batches (
        session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        agent TEXT NOT NULL,
        seq INTEGER NOT NULL,
        events INTEGER NOT NULL,
        body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS batches_by_session ON batches(session_id, at);
    `);
    this.st = {
      create: this.db.prepare("INSERT INTO sessions (name, kind, reason, started_at, until) VALUES (?, ?, ?, ?, ?)"),
      append: this.db.prepare("INSERT INTO batches (session_id, at, agent, seq, events, body) VALUES (?, ?, ?, ?, ?, ?)"),
      count: this.db.prepare("UPDATE sessions SET batches = batches + 1, events = events + ? WHERE id = ?"),
      finish: this.db.prepare("UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL"),
      start: this.db.prepare("UPDATE sessions SET started_at = ? WHERE id = ?"),
      get: this.db.prepare("SELECT * FROM sessions WHERE id = ?"),
      list: this.db.prepare("SELECT * FROM sessions ORDER BY id DESC"),
      open: this.db.prepare("SELECT * FROM sessions WHERE ended_at IS NULL"),
      bodies: this.db.prepare("SELECT body FROM batches WHERE session_id = ? ORDER BY at, rowid"),
      delete: this.db.prepare("DELETE FROM sessions WHERE id = ?"),
      old: this.db.prepare("SELECT id FROM sessions WHERE ended_at IS NOT NULL AND ended_at < ?"),
      overflow: this.db.prepare("SELECT id FROM sessions WHERE ended_at IS NOT NULL ORDER BY id DESC LIMIT -1 OFFSET ?"),
    };
    // Sessions restées ouvertes à l'arrêt précédent du collecteur : closes à leur dernier lot.
    for (const r of this.st.open.all() as unknown as Row[]) this.finish(r.id, r.until ?? r.started_at);
  }

  create(name: string, kind: SessionKind, startedAt: number, until: number | null, reason: string | null = null): SessionInfo {
    const r = this.st.create.run(name, kind, reason, startedAt, until);
    return this.get(Number(r.lastInsertRowid))!;
  }

  append(id: number, batch: Batch, at: number) {
    this.st.append.run(id, at, batch.agent.id, batch.seq, batch.events.length, JSON.stringify(batch));
    this.st.count.run(batch.events.length, id);
  }

  /** Plusieurs lots d'un coup (copie de la boîte noire), dans une transaction. */
  appendMany(id: number, items: { batch: Batch; at: number }[]) {
    this.db.exec("BEGIN");
    try {
      for (const { batch, at } of items) this.append(id, batch, at);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Début réellement couvert (premier événement copié), connu après la copie. */
  setStart(id: number, startedAt: number) {
    this.st.start.run(startedAt, id);
  }

  finish(id: number, endedAt: number) {
    this.st.finish.run(endedAt, id);
  }

  get(id: number): SessionInfo | undefined {
    const r = this.st.get.get(id) as unknown as Row | undefined;
    return r ? toInfo(r) : undefined;
  }

  list(): SessionInfo[] {
    return (this.st.list.all() as unknown as Row[]).map(toInfo);
  }

  /** Lots d'une session, en JSON déjà sérialisé (envoyés tels quels à la page). */
  bodies(id: number): string[] {
    return (this.st.bodies.all(id) as { body: string }[]).map((r) => r.body);
  }

  delete(id: number): boolean {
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

  close() {
    this.db.close();
  }
}
