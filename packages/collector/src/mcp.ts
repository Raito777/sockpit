/**
 * Serveur MCP du collecteur (`/mcp`, Streamable HTTP) : une IA interroge les sessions enregistrées
 * avec des outils prédéfinis (jamais de SQL libre). En lecture seule ; les outils qui enregistrent
 * ou déclenchent (`write`) sont désactivés par défaut et limités (voir `McpWriteLimits`).
 *
 * Accès : jeton `Authorization: Bearer …` s'il est défini ; sans jeton, seuls les noms d'hôte locaux
 * sont acceptés (protection contre le DNS rebinding : une page web ne peut pas l'atteindre).
 */

import { timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  McpServer, createMcpHandler, hostHeaderValidationResponse, localhostAllowedHostnames, localhostAllowedOrigins, originValidationResponse,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { README } from "./schema.js";
import type { SessionStore } from "./sessions.js";
import { QueryError, bandwidth, clientInfo, compareSessions, listSessions, queryEvents, storageSummary, trace, whyNotReceived } from "./queries.js";

/** Actions d'enregistrement offertes à une IA (bloc E) ; absentes = outils en lecture seulement. */
export interface McpWriteActions {
  /** démarre un enregistrement (durée en ms, déjà bornée) ; renvoie la session */
  record(name: string, ms: number): unknown;
  stop(): unknown;
  freeze(seconds: number, name: string): unknown;
  trigger(reason: string): unknown;
}

export interface McpOptions {
  /** jeton exigé (Authorization: Bearer …) ; absent = hôtes locaux seulement */
  token?: string;
  /** noms d'hôte acceptés sans jeton, en plus de localhost, 127.0.0.1 et [::1] */
  allowedHosts?: string[];
  write?: McpWriteActions;
  version?: string;
}

const SessionRef = z.union([z.number().int().positive(), z.literal("last")]).optional()
  .describe("numéro de la session (voir list_sessions) ; absent ou \"last\" : la plus récente");
const Time = z.union([z.string(), z.number()])
  .describe("heure : texte ISO (2026-12-01T13:02:00Z), heure du jour dans le fuseau du collecteur (14:02, 14:02:30), +12.5 (secondes depuis le début de la session) ou millisecondes depuis 1970");

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 1) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

/** Exécute un outil : une erreur de requête devient une réponse lisible, pas une exception. */
function run(fn: () => unknown) {
  try {
    return text(fn());
  } catch (err) {
    if (err instanceof QueryError) return fail(err.message);
    throw err;
  }
}

export function createSockpitMcpServer(store: SessionStore, options: McpOptions = {}): McpServer {
  const server = new McpServer(
    { name: "sockpit", version: options.version ?? "0.0.1" },
    {
      instructions: "Sockpit enregistre le trafic WebSocket / Socket.IO d'un serveur de jeu (qui envoie quoi, à qui, quand ; jamais le contenu). "
        + "Commencer par list_sessions puis session_summary ; why_not_received explique pourquoi un joueur n'a pas reçu un message ; "
        + "query_events et trace pour le détail. La ressource sockpit://readme décrit les notions et les limites.",
    },
  );

  server.registerResource("readme", "sockpit://readme", { title: "Lire d'abord : notions et limites de Sockpit", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: README }] }));

  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool("list_sessions", {
    title: "Sessions enregistrées",
    description: "Sessions enregistrées, la plus récente en premier : numéro, genre (freeze, manual, trigger), origine, raison du déclenchement, début et fin (UTC), durée, nombre d'événements et de joueurs, taille estimée (size_mb), résumé d'une ligne ; taille du fichier (storage).",
    inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional().describe("nombre de sessions (défaut 20)") }),
    annotations: readOnly,
  }, async ({ limit }) => run(() => ({ sessions: listSessions(store, limit ?? 20), storage: storageSummary(store) })));

  server.registerTool("session_summary", {
    title: "Résumé d'une session",
    description: "Résumé précalculé d'une session : durée, joueurs, groupes, événements par sorte, débits, 10 types les plus lourds (octets livrés), 10 plus gros émetteurs, déclenchements (avec leur raison), anomalies (écritures retardées, paquets jamais envoyés, événements perdus, périodes sans détail, plafond de coût atteint), et remarques.",
    inputSchema: z.object({ session: SessionRef }),
    annotations: readOnly,
  }, async ({ session }) => run(() => {
    const id = resolveOrThrow(store, session);
    return store.summary(id);
  }));

  server.registerTool("query_events", {
    title: "Événements",
    description: "Événements d'une session dans l'ordre, filtrés (moment, sorte, type de message, client, groupe), par pages de 500 au plus. "
      + "Sortes : connect, disconnect, join, leave, in (client → serveur), out (serveur → un client), bcast (diffusion à des groupes ; targets, excluded, recipients), wire (écriture retardée), trigger. "
      + "msg_id d'un `in` = cause des envois qu'il a provoqués. Pour la suite : rappeler avec after = next_after.",
    inputSchema: z.object({
      session: SessionRef,
      from: Time.optional(), to: Time.optional(),
      kinds: z.array(z.enum(["connect", "disconnect", "join", "leave", "in", "out", "bcast", "wire", "trigger"])).optional(),
      ev: z.string().optional().describe("nom exact du message (ex. move, state)"),
      client: z.string().optional().describe("identifiant (sid) ou nom lisible : envoyé par, envoyé à, ou visé par une diffusion"),
      group: z.string().optional().describe("groupe (room) : entrées, sorties, diffusions qui le visent ou l'excluent"),
      limit: z.number().int().min(1).max(500).optional().describe("défaut 100"),
      after: z.number().int().optional().describe("next_after de la page précédente"),
    }),
    annotations: readOnly,
  }, async (args) => run(() => queryEvents(store, args)));

  server.registerTool("trace", {
    title: "Cause et effets",
    description: "Pour un événement (son id) : le message entrant qui l'a provoqué (cause), et tout ce que ce message a provoqué (envois, diffusions, entrées et sorties de groupe).",
    inputSchema: z.object({ session: SessionRef, event_id: z.number().int().describe("id de l'événement (query_events)") }),
    annotations: readOnly,
  }, async ({ session, event_id }) => run(() => trace(store, session, event_id)));

  server.registerTool("why_not_received", {
    title: "Pourquoi un joueur n'a pas reçu un message",
    description: "Examine chaque envoi d'un message autour d'un moment et dit, pour un client, s'il était visé : reçu, exclu (émetteur exclu de sa propre diffusion…), pas dans les groupes visés (avec la sortie de groupe et ce qui l'a provoquée), déconnecté, rien envoyé, ou indéterminé ; signale aussi les écritures retardées et ce qui peut fausser la réponse (veille, pertes, plafond de coût).",
    inputSchema: z.object({
      session: SessionRef,
      client: z.string().describe("identifiant (sid) ou nom lisible du joueur"),
      ev: z.string().optional().describe("nom du message attendu ; absent : tout ce qui lui a été ou aurait pu lui être envoyé"),
      at: Time,
      window_s: z.number().min(0.1).max(120).optional().describe("demi-largeur de la fenêtre autour de `at`, en secondes (défaut 5)"),
    }),
    annotations: readOnly,
  }, async (args) => run(() => whyNotReceived(store, args)));

  server.registerTool("client_info", {
    title: "Un joueur",
    description: "Un client (identifiant ou nom lisible) : connexion, déconnexion et raison, groupes au fil du temps, messages envoyés par type, messages reçus directement, écritures retardées.",
    inputSchema: z.object({ session: SessionRef, client: z.string() }),
    annotations: readOnly,
  }, async (args) => run(() => clientInfo(store, args)));

  server.registerTool("bandwidth", {
    title: "Trafic par type",
    description: "Messages et octets par type (sens in, out, bcast), avec débits par seconde ; une diffusion compte autant de livraisons que de destinataires. Avec `ev` : aussi la série seconde par seconde.",
    inputSchema: z.object({ session: SessionRef, ev: z.string().optional(), from: Time.optional(), to: Time.optional() }),
    annotations: readOnly,
  }, async (args) => run(() => bandwidth(store, args)));

  server.registerTool("compare_sessions", {
    title: "Comparer deux sessions",
    description: "Écarts entre deux sessions : débit par type (par seconde, pour comparer des durées différentes), joueurs, groupes, anomalies.",
    inputSchema: z.object({ a: z.union([z.number().int().positive(), z.literal("last")]), b: z.union([z.number().int().positive(), z.literal("last")]) }),
    annotations: readOnly,
  }, async ({ a, b }) => run(() => compareSessions(store, a, b)));

  const write = options.write;
  if (write) {
    const writeHints = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
    server.registerTool("start_recording", {
      title: "Enregistrer",
      description: "Démarre un enregistrement (2 minutes au plus), arrêté par stop_recording ou à la fin de la durée. Un seul enregistrement lancé par une IA à la fois ; nombre limité par heure. N'agit jamais sur le jeu.",
      inputSchema: z.object({ name: z.string().max(100).optional(), seconds: z.number().int().min(1).max(120).optional().describe("durée, 120 au plus (défaut 60)") }),
      annotations: writeHints,
    }, async ({ name, seconds }) => run(() => write.record(name ?? "", (seconds ?? 60) * 1000)));
    server.registerTool("stop_recording", {
      title: "Arrêter l'enregistrement",
      description: "Arrête l'enregistrement lancé par une IA, s'il y en a un.",
      inputSchema: z.object({}),
      annotations: writeHints,
    }, async () => run(() => write.stop()));
    server.registerTool("freeze", {
      title: "Figer les dernières secondes",
      description: "Enregistre en session les dernières secondes gardées en mémoire par le collecteur (boîte noire, 5 minutes au plus). Nombre limité par heure.",
      inputSchema: z.object({ seconds: z.number().int().min(1).max(300).optional().describe("défaut 60"), name: z.string().max(100).optional() }),
      annotations: writeHints,
    }, async ({ seconds, name }) => run(() => write.freeze(seconds ?? 60, name ?? "")));
    server.registerTool("trigger", {
      title: "Déclencher un enregistrement",
      description: "Demande au module dans le jeu un déclenchement : il envoie ses 30 dernières secondes, puis le détail pendant 30 s (session « déclenchement »). Ne change rien au jeu lui-même. Nombre limité par heure.",
      inputSchema: z.object({ reason: z.string().min(1).max(150) }),
      annotations: writeHints,
    }, async ({ reason }) => run(() => write.trigger(reason)));
  }
  return server;
}

function resolveOrThrow(store: SessionStore, ref: number | "last" | undefined): number {
  const id = ref === undefined || ref === "last" ? (store.list()[0]?.id ?? 0) : ref;
  if (!store.get(id)) throw new QueryError(ref === undefined || ref === "last" ? "aucune session enregistrée" : `session inconnue : ${ref}`);
  return id;
}

/** Branche `/mcp` sur le collecteur. */
export function registerMcp(app: FastifyInstance, store: SessionStore, options: McpOptions = {}) {
  const handler = createMcpHandler(() => createSockpitMcpServer(store, options), {
    onerror: (err) => app.log.warn(err, "MCP"),
  });
  const token = options.token ? Buffer.from(`Bearer ${options.token}`) : undefined;
  const hosts = [...localhostAllowedHostnames(), ...(options.allowedHosts ?? [])];

  const route = async (req: FastifyRequest, reply: FastifyReply) => {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      for (const x of Array.isArray(v) ? v : [v]) headers.append(k, x);
    }
    const request = new Request(`http://${req.headers.host ?? "localhost"}${req.url}`, {
      method: req.method,
      headers,
      body: req.method === "POST" ? (typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? null)) : undefined,
    });
    let res: Response | undefined;
    if (token) {
      const got = Buffer.from(String(req.headers.authorization ?? ""));
      if (got.length !== token.length || !timingSafeEqual(got, token)) {
        res = Response.json({ jsonrpc: "2.0", error: { code: -32001, message: "jeton invalide ou absent (Authorization: Bearer …)" }, id: null },
          { status: 401, headers: { "www-authenticate": "Bearer" } });
      }
    } else {
      res = hostHeaderValidationResponse(request, hosts) ?? originValidationResponse(request, [...localhostAllowedOrigins(), ...(options.allowedHosts ?? [])]);
    }
    res ??= await handler.fetch(request);
    reply.code(res.status);
    res.headers.forEach((value, key) => reply.header(key, value));
    if (!res.body) return reply.send();
    if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      return reply.send(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream));
    }
    return reply.send(Buffer.from(await res.arrayBuffer()));
  };
  app.route({ method: ["GET", "POST", "DELETE"], url: "/mcp", handler: route });
  app.addHook("onClose", async () => {
    await handler.close();
  });
}
