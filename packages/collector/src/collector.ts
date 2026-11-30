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
 * - La page compilée (packages/web/dist) est servie à la racine.
 *
 * Ne connaît que les notions génériques du format (espace, client, groupe) : rien de Socket.IO.
 */

import { existsSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import Type from "typebox";
import { BatchSchema, MAX_REASON_LENGTH, type Batch, type CollectorReply } from "@sockpit/protocol";
import type { AgentSummary, LiveMessage } from "./live.js";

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

  const app = Fastify({ logger: options.logger ?? false, bodyLimit: options.bodyLimit ?? 16 * 1024 * 1024 }).withTypeProvider<TypeBoxTypeProvider>();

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

    const res: CollectorReply = {};
    if (sockets.size > 0) res.detail = true;
    // Collecteur (re)lancé après le module : l'état complet manque.
    if (unknown && !batch.snapshot) res.snapshot = true;
    const trig = pendingTrigger.get(batch.agent.id);
    if (trig !== undefined) {
      res.trigger = trig;
      pendingTrigger.delete(batch.agent.id);
    }
    return res;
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

  /* ----- Pages en direct ----- */

  await app.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 } });
  app.get("/live", { websocket: true }, (socket) => {
    const live = socket as unknown as LiveSocket;
    live.skipped = 0;
    sockets.add(live);
    const hello: LiveMessage = { type: "hello", t: Date.now(), agents: [...agents.values()], history: history(Date.now()), blackBoxMs };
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
    async close() {
      clearInterval(pump);
      for (const s of sockets) s.close();
      await app.close();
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
