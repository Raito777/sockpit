/**
 * Accès à la page et à son API (`/api/…`, `/live`).
 *
 * Deux régimes :
 *
 * - **Sans mot de passe** (par défaut) : seuls les noms d'hôte locaux sont acceptés (`localhost`,
 *   `127.0.0.1`, `[::1]`, plus `allowedHosts`). Une page ouverte par l'adresse réseau de la machine,
 *   ou un site qui se fait passer pour `localhost` (DNS rebinding), est refusée. Convient au poste
 *   du développeur et à l'image Docker publiée sur 127.0.0.1.
 * - **Avec mot de passe** (`SOCKPIT_PASSWORD`) : écran de connexion, puis cookie de session
 *   (`HttpOnly`, `SameSite=Strict`, `Secure` en HTTPS), valable 7 jours, gardé en mémoire
 *   (un redémarrage du collecteur déconnecte). Tentatives limitées par adresse.
 *
 * Dans les deux cas, une requête qui porte un `Origin` différent de l'hôte est refusée : un autre
 * site ne peut ni appeler l'API (CSRF) ni ouvrir `/live` (WebSocket) avec le cookie de la page.
 *
 * `/ingest` (jeton du module) et `/mcp` (jeton des IA) ont leurs propres protections. La page
 * compilée elle-même (fichiers statiques) reste servie à tous : elle ne contient aucune donnée.
 */

import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export interface AuthOptions {
  /** mot de passe de la page ; absent = noms d'hôte locaux seulement */
  password?: string;
  /** noms d'hôte acceptés en plus des noms locaux (sans mot de passe) */
  allowedHosts?: string[];
  /** durée d'une connexion. Défaut : 7 jours. */
  sessionMs?: number;
  /** échecs de connexion tolérés par adresse et par quart d'heure. Défaut : 5. */
  maxFailures?: number;
}

const scryptAsync = promisify(scrypt);

export const COOKIE = "sockpit_session";
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]", "::1"];
const FAILURE_WINDOW_MS = 15 * 60_000;
/** au-delà, tous les essais sont refusés pendant la fenêtre (attaque répartie sur beaucoup d'adresses) */
const MAX_FAILURES_TOTAL = 100;
const MAX_SESSIONS = 1_000;
const MAX_PASSWORD_LENGTH = 1_024;

/** Nom d'hôte d'un en-tête `Host` (sans le port), en minuscules. */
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

/** Lit un cookie dans l'en-tête `Cookie`. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** Chemin protégé : l'API de la page et le direct. */
const isProtected = (path: string) => path === "/live" || path === "/api" || path.startsWith("/api/");
/** Routes de connexion : accessibles sans être connecté. */
const OPEN = new Set(["/api/auth", "/api/login", "/api/logout"]);

export interface Auth {
  /** connexions ouvertes (pour les tests) */
  sessions(): number;
}

export async function registerAuth(app: FastifyInstance, options: AuthOptions = {}): Promise<Auth> {
  const sessionMs = options.sessionMs ?? 7 * 24 * 3600_000;
  const maxFailures = options.maxFailures ?? 5;
  const allowed = new Set((options.allowedHosts ?? []).map((h) => hostname(h)));
  const salt = randomBytes(16);
  // scrypt (~50 ms) hors de la boucle : un essai de mot de passe ne retarde pas la réception des lots.
  const hash = (p: string) => scryptAsync(p, salt, 32) as Promise<Buffer>;
  const expected = options.password ? await hash(options.password) : undefined;
  /** jeton de session → fin de validité */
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

  const deny = (reply: FastifyReply, code: number, error: string) => {
    // Refus d'une ouverture de WebSocket : fermer la connexion, sinon elle reste ouverte (et le
    // collecteur ne peut plus s'arrêter tant que le client ne la ferme pas).
    if (reply.request.headers.upgrade) {
      const socket = reply.request.raw.socket;
      reply.header("connection", "close");
      reply.raw.once("finish", () => socket.destroy());
    }
    return reply.code(code).header("cache-control", "no-store").send({ error });
  };

  app.addHook("onRequest", async (req, reply) => {
    // Chemin de la route trouvée, pas l'URL reçue : `/%61pi/sessions` mène à `/api/sessions`.
    const path = req.routeOptions.url ?? req.url.split("?", 1)[0];
    if (!isProtected(path)) return;
    if (!sameOrigin(req)) return deny(reply, 403, "origine refusée");
    if (!expected) {
      const h = hostname(req.headers.host);
      if (!isLocalHost(h) && !allowed.has(h)) {
        return deny(reply, 403, "page accessible seulement en local : définir un mot de passe (SOCKPIT_PASSWORD) pour l'ouvrir d'ailleurs");
      }
      return;
    }
    if (OPEN.has(path) || valid(req)) return;
    return deny(reply, 401, "connexion requise");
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
      reply.header("retry-after", String(Math.max(1, Math.ceil((oldest + FAILURE_WINDOW_MS - now) / 1000))));
      return deny(reply, 429, "trop d'essais : réessayer plus tard");
    }
    const body = req.body as { password?: unknown } | undefined;
    const given = typeof body?.password === "string" ? body.password.slice(0, MAX_PASSWORD_LENGTH) : "";
    if (!timingSafeEqual(await hash(given), expected)) {
      mine.push(now);
      failures.set(ip, mine);
      failuresTotal.push(now);
      if (failures.size > 10_000) failures.clear();
      return deny(reply, 401, "mot de passe incorrect");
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

/** En-têtes de sécurité de chaque réponse (la page n'est faite que de fichiers servis par le collecteur). */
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
