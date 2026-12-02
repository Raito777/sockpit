/**
 * Access to the page and its API (`/api/…`, `/live`).
 *
 * Two modes:
 *
 * - **Without a password** (default): only local host names are accepted (`localhost`,
 *   `127.0.0.1`, `[::1]`, plus `allowedHosts`). A page opened through the machine's network address,
 *   or a site pretending to be `localhost` (DNS rebinding), is refused. Fits a developer's
 *   machine and the Docker image published on 127.0.0.1.
 * - **With a password** (`SOCKPIT_PASSWORD`): login screen, then a session cookie
 *   (`HttpOnly`, `SameSite=Strict`, `Secure` over HTTPS), valid for 7 days, kept in memory
 *   (restarting the collector logs everyone out). Attempts are limited per address.
 *
 * In both cases, a request carrying an `Origin` different from the host is refused: another
 * site can neither call the API (CSRF) nor open `/live` (WebSocket) with the page's cookie.
 *
 * `/ingest` (module token) and `/mcp` (AI token) have their own protections. The built
 * page itself (static files) is served to everyone: it contains no data.
 */

import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export interface AuthOptions {
  /** page password; unset = local host names only */
  password?: string;
  /** host names accepted in addition to local names (without a password) */
  allowedHosts?: string[];
  /** login duration. Default: 7 days. */
  sessionMs?: number;
  /** failed logins tolerated per address per quarter hour. Default: 5. */
  maxFailures?: number;
}

const scryptAsync = promisify(scrypt);

export const COOKIE = "sockpit_session";
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]", "::1"];
const FAILURE_WINDOW_MS = 15 * 60_000;
/** beyond this, every attempt is refused for the window (attack spread over many addresses) */
const MAX_FAILURES_TOTAL = 100;
const MAX_SESSIONS = 1_000;
const MAX_PASSWORD_LENGTH = 1_024;

/** Host name of a `Host` header (without the port), lowercase. */
export function hostname(host: string | undefined): string {
  if (!host) return "";
  const h = host.trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  const colon = h.indexOf(":");
  return colon === -1 ? h : h.slice(0, colon);
}

export function isLocalHost(host: string | undefined): boolean {
  const h = hostname(host);
  return LOCAL_HOSTS.includes(h) || h.endsWith(".localhost");
}

/** Reads a cookie from the `Cookie` header. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** Protected path: the page's API and the live feed. */
const isProtected = (path: string) => path === "/live" || path === "/api" || path.startsWith("/api/");
/** Login routes: reachable without being logged in. */
const OPEN = new Set(["/api/auth", "/api/login", "/api/logout"]);

export interface Auth {
  /** open sessions (for tests) */
  sessions(): number;
}

export async function registerAuth(app: FastifyInstance, options: AuthOptions = {}): Promise<Auth> {
  const sessionMs = options.sessionMs ?? 7 * 24 * 3600_000;
  const maxFailures = options.maxFailures ?? 5;
  const allowed = new Set((options.allowedHosts ?? []).map((h) => hostname(h)));
  const salt = randomBytes(16);
  // scrypt (~50 ms) off the event loop: a password attempt doesn't delay batch reception.
  const hash = (p: string) => scryptAsync(p, salt, 32) as Promise<Buffer>;
  const expected = options.password ? await hash(options.password) : undefined;
  /** session token → expiry */
  const sessions = new Map<string, number>();
  const failures = new Map<string, number[]>();
  let failuresTotal: number[] = [];

  const valid = (req: FastifyRequest) => {
    const token = readCookie(req.headers.cookie, COOKIE);
    if (!token) return false;
    const until = sessions.get(token);
    if (until === undefined) return false;
    if (until < Date.now()) {
      sessions.delete(token);
      return false;
    }
    return true;
  };

  const sameOrigin = (req: FastifyRequest) => {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host.toLowerCase() === String(req.headers.host ?? "").toLowerCase();
    } catch {
      return false;
    }
  };

  const deny = (reply: FastifyReply, code: number, error: string, extra: Record<string, unknown> = {}) => {
    // Refusing a WebSocket upgrade: close the connection, otherwise it stays open (and the
    // collector can't stop until the client closes it).
    if (reply.request.headers.upgrade) {
      const socket = reply.request.raw.socket;
      reply.header("connection", "close");
      reply.raw.once("finish", () => socket.destroy());
    }
    return reply.code(code).header("cache-control", "no-store").send({ error, ...extra });
  };

  app.addHook("onRequest", async (req, reply) => {
    // Path of the matched route, not the received URL: `/%61pi/sessions` leads to `/api/sessions`.
    const path = req.routeOptions.url ?? req.url.split("?", 1)[0];
    if (!isProtected(path)) return;
    if (!sameOrigin(req)) return deny(reply, 403, "origin refused");
    if (!expected) {
      const h = hostname(req.headers.host);
      if (!isLocalHost(h) && !allowed.has(h)) {
        // `localOnly`: the page explains it (address seen, how to open it from elsewhere).
        return deny(reply, 403, "page only reachable locally: set a password (SOCKPIT_PASSWORD) to open it from elsewhere", { localOnly: true });
      }
      return;
    }
    if (OPEN.has(path) || valid(req)) return;
    return deny(reply, 401, "login required");
  });

  const secure = (req: FastifyRequest) => req.protocol === "https";
  const cookie = (req: FastifyRequest, value: string, maxAgeS: number) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${secure(req) ? "; Secure" : ""}`;

  app.get("/api/auth", async (req, reply) => {
    reply.header("cache-control", "no-store");
    return { required: !!expected, authenticated: !expected || valid(req) };
  });

  app.post("/api/login", async (req, reply) => {
    if (!expected) return { ok: true };
    const now = Date.now();
    const ip = req.ip;
    const mine = (failures.get(ip) ?? []).filter((t) => t > now - FAILURE_WINDOW_MS);
    failuresTotal = failuresTotal.filter((t) => t > now - FAILURE_WINDOW_MS);
    if (mine.length >= maxFailures || failuresTotal.length >= MAX_FAILURES_TOTAL) {
      const oldest = Math.min(mine[0] ?? now, failuresTotal.length >= MAX_FAILURES_TOTAL ? failuresTotal[0] : now);
      const waitMs = Math.max(1_000, oldest + FAILURE_WINDOW_MS - now);
      reply.header("retry-after", String(Math.ceil(waitMs / 1000)));
      return deny(reply, 429, "too many attempts: try again later", { retryAfterMs: waitMs });
    }
    const body = req.body as { password?: unknown } | undefined;
    const given = typeof body?.password === "string" ? body.password.slice(0, MAX_PASSWORD_LENGTH) : "";
    if (!timingSafeEqual(await hash(given), expected)) {
      mine.push(now);
      failures.set(ip, mine);
      failuresTotal.push(now);
      if (failures.size > 10_000) failures.clear();
      return deny(reply, 401, "wrong password", { triesLeft: Math.max(0, maxFailures - mine.length) });
    }
    failures.delete(ip);
    for (const [t, until] of sessions) if (until < now) sessions.delete(t);
    while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
    const token = randomBytes(32).toString("base64url");
    sessions.set(token, now + sessionMs);
    reply.header("set-cookie", cookie(req, token, Math.floor(sessionMs / 1000))).header("cache-control", "no-store");
    return { ok: true };
  });

  app.post("/api/logout", async (req, reply) => {
    const token = readCookie(req.headers.cookie, COOKIE);
    if (token) sessions.delete(token);
    reply.header("set-cookie", cookie(req, "", 0)).header("cache-control", "no-store");
    return { ok: true };
  });

  return { sessions: () => sessions.size };
}

/** Security headers of every response (the page is made only of files served by the collector). */
export function registerSecurityHeaders(app: FastifyInstance) {
  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-frame-options", "DENY");
    reply.header(
      "content-security-policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; " +
        "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    );
  });
}
