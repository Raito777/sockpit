/**
 * Sockpit — collecteur.
 *
 * - `POST /ingest` : lots du module (format v1, validés par le schéma TypeBox, taille bornée,
 *   jeton facultatif). La réponse dit au module si quelqu'un regarde (`detail`), s'il faut un
 *   instantané (`snapshot`) et s'il faut déclencher un enregistrement (`trigger`).
 * - Boîte noire : les lots des dernières minutes (5 par défaut) en mémoire, bornée en événements.
 * - `GET /live` (WebSocket) : la page reçoit les dernières secondes, puis les lots en direct,
 *   regroupés toutes les 100 ms. Tant qu'une page est ouverte, le module envoie le détail.
 * - `POST /api/trigger`, `GET /api/state` : bouton « enregistrer » et état pour la page.
 * - Sessions enregistrées en SQLite (`/api/sessions…`) : figer la boîte noire, enregistrer jusqu'à
 *   l'arrêt, ou automatiquement autour de chaque déclenchement du module (30 s avant, 30 s après).
 *   Résumé (`/summary`, JSON ou Markdown) et export d'une session en fichier SQLite autonome
 *   (`/export`), qui se décrit lui-même : à donner tel quel à une IA.
 * - Serveur MCP (`/mcp`) : une IA interroge les sessions avec des outils prédéfinis (mcp.ts).
 * - La page compilée (packages/web/dist) est servie à la racine.
 *
 * Ne connaît que les notions génériques du format (espace, client, groupe) : rien de Socket.IO.
 */

import { createReadStream, existsSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import Type from "typebox";
import { BatchSchema, MAX_REASON_LENGTH, type Batch, type CollectorReply } from "@sockpit/protocol";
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
  /** jeton attendu dans `Authorization: Bearer …` sur /ingest ; absent = pas de vérification */
  token?: string;
  /** durée gardée en mémoire (boîte noire). Défaut : 5 minutes. */
  blackBoxMs?: number;
  /** nombre maximal d'événements gardés en mémoire, toutes durées confondues. Défaut : 2 000 000. */
  maxEvents?: number;
  /** durée envoyée à une page qui s'ouvre. Défaut : 30 s. */
  historyMs?: number;
  /** regroupement des lots vers les pages. Défaut : 100 ms. */
  liveIntervalMs?: number;
  /** taille maximale d'un lot reçu (octets). Défaut : 16 Mio. */
  bodyLimit?: number;
  /** dossier de la page compilée ; absent ou inexistant = pas de page servie */
  webRoot?: string;
  /** journal de Fastify. Défaut : false. */
  logger?: boolean;
  /** au-delà de ce volume en attente vers une page (octets), les lots sont sautés. Défaut : 8 Mio. */
  maxPending?: number;
  /** fichier SQLite des sessions. Défaut : ":memory:" (perdues à l'arrêt). */
  dataPath?: string;
  /** durée maximale d'un enregistrement. Défaut : 10 minutes. */
  maxRecordMs?: number;
  /** enregistrement sur déclenchement : avant et après le `trigger`. Défaut : 30 s et 30 s. */
  triggerBeforeMs?: number;
  triggerAfterMs?: number;
  /** conservation des sessions terminées. Défaut : 30 jours et 10 sessions (les plus anciennes partent). */
  retentionMs?: number;
  maxSessions?: number;
  /**
   * Accès à la page et à son API : sans mot de passe, noms d'hôte locaux seulement ; avec
   * `password`, écran de connexion et cookie de session (auth.ts).
   */
  auth?: AuthOptions;
  /** derrière un proxy inverse (HTTPS) : croire `X-Forwarded-For` / `X-Forwarded-Proto`. Défaut : false. */
  trustProxy?: boolean;
  /** serveur MCP sur `/mcp` (actif par défaut) ; false pour le couper */
  mcp?: false | {
    /** jeton exigé (Authorization: Bearer …) ; absent = noms d'hôte locaux seulement */
    token?: string;
    /** noms d'hôte acceptés sans jeton, en plus des noms locaux */
    allowedHosts?: string[];
    /** outils qui enregistrent ou déclenchent (désactivés par défaut) */
    write?: boolean;
    /** limites de ces outils ; défaut : 2 min par enregistrement, 20 enregistrements et 10 déclenchements par heure */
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
  /** pages ouvertes */
  viewers(): number;
  stats(): { agents: AgentSummary[]; stored: number; storedEvents: number; viewers: number; rejected: number };
  sessions: SessionStore;
  auth: Auth;
  close(): Promise<void>;
}

/** Couper au-delà de cette taille un lot envoyé à une page qui s'ouvre (en événements). */
const MAX_HISTORY_EVENTS = 300_000;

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

  /* ----- État ----- */

  const agents = new Map<string, AgentSummary>();
  const lastSeq = new Map<string, number>();
  /** déclenchement demandé par la page, à transmettre à chaque agent au prochain lot */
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

  /* ----- Réception des lots ----- */

  app.post("/ingest", { schema: { body: BatchSchema } }, async (req, reply) => {
    if (token) {
      const got = Buffer.from(String(req.headers.authorization ?? ""));
      if (got.length !== token.length || !timingSafeEqual(got, token)) {
        rejected++;
        return reply.code(401).send({ error: "jeton invalide" });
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
      // Un échec d'écriture des sessions ne doit pas priver le module de sa réponse.
      app.log.error(err, "enregistrement d'un lot dans les sessions");
    }

    const res: CollectorReply = {};
    // Détail tant qu'une page regarde ou qu'un enregistrement est en cours (lancé par l'API ou une
    // IA, sans page ouverte : sinon le module resterait en veille et la session sans détail).
    if (sockets.size > 0 || active.size > 0) res.detail = true;
    // Collecteur (re)lancé après le module : l'état complet manque.
    if (unknown && !batch.snapshot) res.snapshot = true;
    // Enregistrement qui commence : un instantané au début, pour que la relecture sache tout de
    // suite qui est dans quel groupe (sinon jusqu'à 10 s sans état).
    if (snapshotWanted.delete(batch.agent.id) && !batch.snapshot) res.snapshot = true;
    const trig = pendingTrigger.get(batch.agent.id);
    if (trig !== undefined) {
      res.trigger = trig;
      pendingTrigger.delete(batch.agent.id);
    }
    return res;
  });

  /* ----- Sessions ----- */

  /** Conservation : à chaque fin de session et toutes les heures (sessions trop anciennes). */
  const pruneSessions = () => store.prune(Date.now() - retentionMs, maxSessions);

  /** enregistrements en cours : id → fin prévue, et genre */
  const active = new Map<number, { until: number; kind: SessionKind; startedAt: number }>();
  /** agents à qui demander un instantané à leur prochain lot (début d'un enregistrement) */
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
      app.log.error(err, "fin d'une session");
    }
    announce();
  };

  /**
   * Copie de la boîte noire depuis `from` (heure de réception) ; le début de la session devient
   * le premier événement copié (la boîte noire peut couvrir moins que demandé).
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

  /** Chaque lot reçu : ajouté aux enregistrements en cours ; un `trigger` en démarre un. */
  function record(batch: Batch, now: number) {
    for (const [id, r] of active) {
      if (now > r.until) finish(id, r.until);
      else store.append(id, batch, now);
    }
    const trig = batch.events.find((e) => e.k === "trigger");
    if (!trig || trig.k !== "trigger") return;
    const reason = `${trig.source}: ${trig.reason}`;
    for (const [, r] of active) {
      if (r.kind !== "trigger") continue;
      // Déjà en cours : on prolonge (dans la limite de durée), sans nouvelle session.
      r.until = Math.min(Math.max(r.until, now + triggerAfterMs), r.startedAt + maxRecordMs);
      return;
    }
    const from = now - triggerBeforeMs;
    const s = store.create("", "trigger", from, now + triggerAfterMs, reason);
    active.set(s.id, { until: now + triggerAfterMs, kind: "trigger", startedAt: now });
    // Le lot courant est déjà dans la boîte noire : la copie l'inclut.
    copyBlackBox(s.id, from);
    announce();
  }

  // Fin des enregistrements quand plus aucun lot n'arrive (jeu arrêté après une erreur).
  let ticks = 0;
  const sessionTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, r] of active) if (now > r.until) finish(id, r.until);
    // Pendant un enregistrement : la page voit sa taille grandir.
    if (active.size && ++ticks % 2 === 0) announce();
  }, 1_000);
  sessionTimer.unref();
  // Sessions d'une version précédente (lots seulement) : rangées en arrière-plan, par paquets,
  // sans bloquer la réception des lots.
  let backfillTimer: ReturnType<typeof setTimeout> | undefined;
  const backfill = () => {
    backfillTimer = undefined;
    let more = false;
    try {
      more = store.backfillStep();
    } catch (err) {
      app.log.error(err, "conversion d'une ancienne session");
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
    if (!session) return reply.code(404).send({ error: "session inconnue" });
    if (!session.indexed) return reply.code(409).send({ error: "session en cours de conversion : réessayer dans un instant" });
    // Lots reconstitués à partir des événements rangés (les lots bruts ne sont pas gardés).
    return reply.type("application/json").send(JSON.stringify({ session, batches: store.replay(id) }));
  });

  app.get("/api/sessions/:id/summary", {
    schema: { params: Id, querystring: Type.Object({ format: Type.Optional(Type.Union([Type.Literal("json"), Type.Literal("md")])) }) },
  }, async (req, reply) => {
    const id = (req.params as { id: number }).id;
    const sum = store.summary(id);
    if (!sum) return reply.code(404).send({ error: "session inconnue" });
    if ((req.query as { format?: string }).format === "md") return reply.type("text/markdown; charset=utf-8").send(summaryMarkdown(sum));
    return sum;
  });

  app.get("/api/sessions/:id/export", {
    schema: { params: Id },
  }, async (req, reply) => {
    const id = (req.params as { id: number }).id;
    const s = store.get(id);
    if (!s) return reply.code(404).send({ error: "session inconnue" });
    if (!s.indexed) return reply.code(409).send({ error: "session en cours de conversion : réessayer dans un instant" });
    const dir = await mkdtemp(join(tmpdir(), "sockpit-export-"));
    const file = join(dir, "session.db");
    try {
      store.exportSession(id, file);
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
    const stream = createReadStream(file);
    const cleanup = () => void rm(dir, { recursive: true, force: true });
    stream.on("close", cleanup);
    return reply
      .type("application/vnd.sqlite3")
      .header("content-disposition", `attachment; filename="${exportName(s)}"`)
      .send(stream);
  });

  /** Fige les dernières secondes de la boîte noire en session ; undefined si elle est vide. */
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
    if (!s) return reply.code(409).send({ error: "boîte noire vide" });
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
    if (!active.has(id)) return reply.code(409).send({ error: "pas d'enregistrement en cours pour cette session" });
    finish(id, Date.now());
    return store.get(id);
  });

  app.delete("/api/sessions/:id", { schema: { params: Id } }, async (req, reply) => {
    const id = (req.params as { id: number }).id;
    active.delete(id);
    if (!store.delete(id)) return reply.code(404).send({ error: "session inconnue" });
    announce();
    return { deleted: id };
  });

  /* ----- API pour la page ----- */

  app.get("/api/state", async () => ({ t: Date.now(), viewers: sockets.size, blackBoxMs, agents: [...agents.values()] }));

  app.post("/api/trigger", {
    schema: { querystring: Type.Object({ reason: Type.Optional(Type.String({ maxLength: MAX_REASON_LENGTH })) }) },
  }, async (req) => {
    const reason = (req.query as { reason?: string }).reason || "bouton de la page";
    for (const id of agents.keys()) pendingTrigger.set(id, reason);
    return { agents: agents.size, reason };
  });

  /* ----- Serveur MCP (IA) ----- */

  if (options.mcp !== false) {
    const m = options.mcp ?? {};
    const limits: McpWriteLimits = { maxRecordMs: 120_000, recordingsPerHour: 20, triggersPerHour: 10, ...m.limits };
    /** heures des actions de l'IA dans la dernière heure */
    const recordings: number[] = [];
    const triggers: number[] = [];
    let aiRecording: number | undefined;
    const quota = (list: number[], max: number, what: string) => {
      const now = Date.now();
      while (list.length && list[0] < now - 3600_000) list.shift();
      if (list.length >= max) {
        throw new QueryError(`limite atteinte : ${max} ${what} par heure pour une IA ; prochain possible à ${new Date(list[0] + 3600_000).toISOString()}`);
      }
      list.push(now);
      return max - list.length;
    };
    const write: McpWriteActions | undefined = m.write ? {
      record(name, ms) {
        if (aiRecording !== undefined && active.has(aiRecording)) throw new QueryError(`un enregistrement lancé par une IA est déjà en cours (session ${aiRecording}) : stop_recording d'abord`);
        const left = quota(recordings, limits.recordingsPerHour, "enregistrements");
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
        if (aiRecording === undefined || !active.has(aiRecording)) throw new QueryError("aucun enregistrement lancé par une IA n'est en cours");
        const id = aiRecording;
        aiRecording = undefined;
        finish(id, Date.now());
        return { session: store.get(id), next: "session_summary pour la lire" };
      },
      freeze(seconds, name) {
        const left = quota(recordings, limits.recordingsPerHour, "enregistrements");
        const s = freezeNow(seconds, name, "mcp");
        if (!s) {
          recordings.pop();
          throw new QueryError("boîte noire vide : aucun lot reçu du module ces dernières minutes");
        }
        return { session: s, recordings_left_this_hour: left };
      },
      trigger(reason) {
        if (agents.size === 0) throw new QueryError("aucun module branché sur ce collecteur");
        const left = quota(triggers, limits.triggersPerHour, "déclenchements");
        for (const id of agents.keys()) pendingTrigger.set(id, `IA : ${reason}`.slice(0, MAX_REASON_LENGTH));
        return { agents: agents.size, reason, triggers_left_this_hour: left, next: "une session « déclenchement » apparaît dans list_sessions dès le prochain lot du module" };
      },
    } : undefined;
    registerMcp(app, store, { token: m.token, allowedHosts: m.allowedHosts, write });
  }

  /* ----- Pages en direct ----- */

  await app.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 } });
  app.get("/live", { websocket: true }, (socket) => {
    const live = socket as unknown as LiveSocket;
    live.skipped = 0;
    sockets.add(live);
    const hello: LiveMessage = { type: "hello", t: Date.now(), agents: [...agents.values()], history: history(Date.now()), blackBoxMs, sessions: store.list(), storage: store.storage() };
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
      // Page trop lente : on saute ce paquet de lots plutôt que d'accumuler en mémoire.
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
          app.log.error(err, "fin d'une session à l'arrêt");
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

/** Nom du fichier exporté : sockpit-2026-12-01T14-02-03-raison.db (ASCII seulement). */
export function exportName(s: SessionInfo): string {
  const date = new Date(s.startedAt).toISOString().slice(0, 19).replace(/:/g, "-");
  const what = (s.name || s.reason || s.kind).normalize("NFD").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).toLowerCase();
  return `sockpit-${date}${what ? `-${what}` : ""}.db`;
}
