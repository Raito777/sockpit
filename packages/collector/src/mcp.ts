/**
 * The collector's MCP server (`/mcp`, Streamable HTTP): an AI queries recorded sessions
 * with predefined tools (never free SQL). Read-only; the tools that record
 * or trigger (`write`) are disabled by default and rate-limited (see `McpWriteLimits`).
 *
 * Access: `Authorization: Bearer …` token if set; without a token, only local host names
 * are accepted (protection against DNS rebinding: a web page cannot reach it).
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

/** Recording actions offered to an AI (block E); absent = read-only tools. */
export interface McpWriteActions {
  /** starts a recording (duration in ms, already bounded); returns the session */
  record(name: string, ms: number): unknown;
  stop(): unknown;
  freeze(seconds: number, name: string): unknown;
  trigger(reason: string): unknown;
}

export interface McpOptions {
  /** required token (Authorization: Bearer …); unset = local hosts only */
  token?: string;
  /** host names accepted without a token, in addition to localhost, 127.0.0.1 and [::1] */
  allowedHosts?: string[];
  write?: McpWriteActions;
  version?: string;
}

const SessionRef = z.union([z.number().int().positive(), z.literal("last")]).optional()
  .describe("session number (see list_sessions); absent or \"last\": the most recent");
const Time = z.union([z.string(), z.number()])
  .describe("time: ISO text (2026-12-01T13:02:00Z), time of day in the collector's time zone (14:02, 14:02:30), +12.5 (seconds since the start of the session) or milliseconds since 1970");

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 1) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

/** Runs a tool: a query error becomes a readable answer, not an exception. */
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
      instructions: "Sockpit records the WebSocket / Socket.IO traffic of a game server (who sends what, to whom, when; never the content). "
        + "Start with list_sessions then session_summary; why_not_received explains why a player did not receive a message; "
        + "query_events and trace for detail. The sockpit://readme resource describes the concepts and limits.",
    },
  );

  server.registerResource("readme", "sockpit://readme", { title: "Read first: Sockpit concepts and limits", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: README }] }));

  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool("list_sessions", {
    title: "Recorded sessions",
    description: "Recorded sessions, most recent first: number, kind (freeze, manual, trigger), origin, trigger reason, trigger_occurrences (how many times the recorded error(s) happened in all: an error that comes back is recorded once, then only counted) and last_trigger, start and end (UTC), duration, number of events and players, estimated size (size_mb), one-line summary; file size (storage).",
    inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional().describe("number of sessions (default 20)") }),
    annotations: readOnly,
  }, async ({ limit }) => run(() => ({ sessions: listSessions(store, limit ?? 20), storage: storageSummary(store) })));

  server.registerTool("session_summary", {
    title: "Session summary",
    description: "Precomputed summary of a session: duration, players, groups, events by kind, rates, 10 heaviest types (delivered bytes), 10 top senders, triggers (with their reason and occurrences; trigger_groups: repeats counted after the session), anomalies (delayed writes, packets never sent, lost events, periods without detail, cost ceiling reached), and notes.",
    inputSchema: z.object({ session: SessionRef }),
    annotations: readOnly,
  }, async ({ session }) => run(() => {
    const id = resolveOrThrow(store, session);
    return store.summary(id);
  }));

  server.registerTool("query_events", {
    title: "Events",
    description: "Events of a session in order, filtered (time, kind, message type, client, group), in pages of 500 at most. "
      + "Kinds: connect, disconnect, join, leave, in (client → server), out (server → one client), bcast (broadcast to groups; targets, excluded, recipients), wire (delayed write), trigger. "
      + "msg_id of an `in` = cause of the sends it produced. For more: call again with after = next_after.",
    inputSchema: z.object({
      session: SessionRef,
      from: Time.optional(), to: Time.optional(),
      kinds: z.array(z.enum(["connect", "disconnect", "join", "leave", "in", "out", "bcast", "wire", "trigger"])).optional(),
      ev: z.string().optional().describe("exact message name (e.g. move, state)"),
      client: z.string().optional().describe("identifier (sid) or readable name: sent by, sent to, or targeted by a broadcast"),
      group: z.string().optional().describe("group (room): joins, leaves, broadcasts targeting or excluding it"),
      limit: z.number().int().min(1).max(500).optional().describe("default 100"),
      after: z.number().int().optional().describe("next_after of the previous page"),
    }),
    annotations: readOnly,
  }, async (args) => run(() => queryEvents(store, args)));

  server.registerTool("trace", {
    title: "Cause and effects",
    description: "For an event (its id): the incoming message that caused it (cause), and everything that message caused (sends, broadcasts, group joins and leaves).",
    inputSchema: z.object({ session: SessionRef, event_id: z.number().int().describe("event id (query_events)") }),
    annotations: readOnly,
  }, async ({ session, event_id }) => run(() => trace(store, session, event_id)));

  server.registerTool("why_not_received", {
    title: "Why a player did not receive a message",
    description: "Examines each send of a message around a given time and says, for one client, whether it was targeted: received, excluded (sender excluded from its own broadcast…), not in the target groups (with the group leave and what caused it), disconnected, nothing sent, or undetermined; also reports delayed writes and what may skew the answer (idle mode, losses, cost ceiling).",
    inputSchema: z.object({
      session: SessionRef,
      client: z.string().describe("identifier (sid) or readable name of the player"),
      ev: z.string().optional().describe("name of the expected message; absent: everything that was or could have been sent to it"),
      at: Time,
      window_s: z.number().min(0.1).max(120).optional().describe("half-width of the window around `at`, in seconds (default 5)"),
    }),
    annotations: readOnly,
  }, async (args) => run(() => whyNotReceived(store, args)));

  server.registerTool("client_info", {
    title: "One player",
    description: "One client (identifier or readable name): connection, disconnection and reason, groups over time, messages sent by type, messages received directly, delayed writes.",
    inputSchema: z.object({ session: SessionRef, client: z.string() }),
    annotations: readOnly,
  }, async (args) => run(() => clientInfo(store, args)));

  server.registerTool("bandwidth", {
    title: "Traffic by type",
    description: "Messages and bytes by type (direction in, out, bcast), with per-second rates; a broadcast counts as many deliveries as recipients. With `ev`: also the second-by-second series.",
    inputSchema: z.object({ session: SessionRef, ev: z.string().optional(), from: Time.optional(), to: Time.optional() }),
    annotations: readOnly,
  }, async (args) => run(() => bandwidth(store, args)));

  server.registerTool("compare_sessions", {
    title: "Compare two sessions",
    description: "Differences between two sessions: rate by type (per second, to compare different durations), players, groups, anomalies.",
    inputSchema: z.object({ a: z.union([z.number().int().positive(), z.literal("last")]), b: z.union([z.number().int().positive(), z.literal("last")]) }),
    annotations: readOnly,
  }, async ({ a, b }) => run(() => compareSessions(store, a, b)));

  const write = options.write;
  if (write) {
    const writeHints = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
    server.registerTool("start_recording", {
      title: "Record",
      description: "Starts a recording (2 minutes at most), stopped by stop_recording or when the duration ends. Only one AI-started recording at a time; limited number per hour. Never acts on the game.",
      inputSchema: z.object({ name: z.string().max(100).optional(), seconds: z.number().int().min(1).max(120).optional().describe("duration, 120 at most (default 60)") }),
      annotations: writeHints,
    }, async ({ name, seconds }) => run(() => write.record(name ?? "", (seconds ?? 60) * 1000)));
    server.registerTool("stop_recording", {
      title: "Stop the recording",
      description: "Stops the recording started by an AI, if there is one.",
      inputSchema: z.object({}),
      annotations: writeHints,
    }, async () => run(() => write.stop()));
    server.registerTool("freeze", {
      title: "Freeze the last seconds",
      description: "Saves as a session the last seconds kept in memory by the collector (black box, 5 minutes at most). Limited number per hour.",
      inputSchema: z.object({ seconds: z.number().int().min(1).max(300).optional().describe("default 60"), name: z.string().max(100).optional() }),
      annotations: writeHints,
    }, async ({ seconds, name }) => run(() => write.freeze(seconds ?? 60, name ?? "")));
    server.registerTool("trigger", {
      title: "Trigger a recording",
      description: "Asks the module inside the game for a trigger: it sends its last 30 seconds, then detail for 30 s (\"trigger\" session). Changes nothing in the game itself. Limited number per hour.",
      inputSchema: z.object({ reason: z.string().min(1).max(150) }),
      annotations: writeHints,
    }, async ({ reason }) => run(() => write.trigger(reason)));
  }
  return server;
}

function resolveOrThrow(store: SessionStore, ref: number | "last" | undefined): number {
  const id = ref === undefined || ref === "last" ? (store.list()[0]?.id ?? 0) : ref;
  if (!store.get(id)) throw new QueryError(ref === undefined || ref === "last" ? "no recorded session" : `unknown session: ${ref}`);
  return id;
}

/** Attaches `/mcp` to the collector. */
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
        res = Response.json({ jsonrpc: "2.0", error: { code: -32001, message: "invalid or missing token (Authorization: Bearer …)" }, id: null },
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
