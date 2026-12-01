/** Accès à la page : noms d'hôte locaux sans mot de passe, connexion avec mot de passe, origine, en-têtes. */

import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { createCollector, type CollectorOptions } from "../src/collector.js";
import { hostname, isLocalHost, readCookie } from "../src/auth.js";

async function start(opts: CollectorOptions = {}) {
  const c = await createCollector({ liveIntervalMs: 20, ...opts });
  await c.app.listen({ port: 0, host: "127.0.0.1" });
  const addr = c.app.server.address() as { port: number };
  return { c, port: addr.port };
}

/** Ouvre /live ; rend le code HTTP du refus, ou 101 si la connexion s'ouvre. */
function liveStatus(port: number, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers });
    ws.once("open", () => {
      ws.close();
      resolve(101);
    });
    ws.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.once("error", () => undefined);
  });
}

const sessionCookie = (setCookie: string | string[] | undefined) => {
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return raw?.split(";")[0] ?? "";
};

test("outils : nom d'hôte, hôte local, cookie", () => {
  assert.equal(hostname("LocalHost:4700"), "localhost");
  assert.equal(hostname("[::1]:4700"), "[::1]");
  assert.equal(hostname("192.168.1.10"), "192.168.1.10");
  assert.ok(isLocalHost("127.0.0.1:4700"));
  assert.ok(isLocalHost("sockpit.localhost"));
  assert.ok(!isLocalHost("localhost.evil.com"));
  assert.ok(!isLocalHost("192.168.1.10:4700"));
  assert.equal(readCookie("a=1; sockpit_session=xyz; b=2", "sockpit_session"), "xyz");
  assert.equal(readCookie("a=1", "sockpit_session"), undefined);
});

test("sans mot de passe : noms d'hôte locaux seulement (réseau, DNS rebinding)", async () => {
  const { c, port } = await start({ auth: { allowedHosts: ["sockpit.lan"] } });
  try {
    const ok = await c.app.inject({ url: "/api/sessions", headers: { host: "localhost:4700" } });
    assert.equal(ok.statusCode, 200);
    const lan = await c.app.inject({ url: "/api/sessions", headers: { host: "192.168.1.10:4700" } });
    assert.equal(lan.statusCode, 403);
    assert.match(lan.json().error, /SOCKPIT_PASSWORD/);
    const rebinding = await c.app.inject({ url: "/api/state", headers: { host: "attaquant.example:4700" } });
    assert.equal(rebinding.statusCode, 403);
    const extra = await c.app.inject({ url: "/api/sessions", headers: { host: "sockpit.lan" } });
    assert.equal(extra.statusCode, 200, "nom d'hôte ajouté par SOCKPIT_HOSTS");
    const auth = await c.app.inject({ url: "/api/auth" });
    assert.deepEqual(auth.json(), { required: false, authenticated: true });
    assert.equal(await liveStatus(port), 101);
    assert.equal(await liveStatus(port, { host: "192.168.1.10" }), 403);
    // Ce qui a sa propre protection n'est pas touché.
    const ingest = await c.app.inject({ method: "POST", url: "/ingest", headers: { host: "sockpit:4700" }, payload: { v: 1 } });
    assert.equal(ingest.statusCode, 400, "/ingest : refusé par le schéma, pas par l'accès à la page");
  } finally {
    await c.close();
  }
});

test("une autre origine ne peut ni appeler l'API ni ouvrir le direct (CSRF, WebSocket)", async () => {
  const { c, port } = await start();
  try {
    const csrf = await c.app.inject({ method: "POST", url: "/api/sessions/record", headers: { origin: "https://attaquant.example" } });
    assert.equal(csrf.statusCode, 403);
    assert.equal(c.sessions.list().length, 0, "aucun enregistrement lancé");
    const same = await c.app.inject({ method: "POST", url: "/api/sessions/record", headers: { host: "localhost:4700", origin: "http://localhost:4700" } });
    assert.equal(same.statusCode, 200);
    assert.equal(await liveStatus(port, { origin: "https://attaquant.example" }), 403);
    assert.equal(await liveStatus(port, { origin: `http://127.0.0.1:${port}` }), 101);
  } finally {
    await c.close();
  }
});

test("avec mot de passe : connexion, cookie, direct, déconnexion", async () => {
  const { c, port } = await start({ auth: { password: "correct horse" } });
  try {
    // Le mot de passe ouvre aussi l'accès hors des noms locaux.
    const host = { host: "sockpit.example.com" };
    const before = await c.app.inject({ url: "/api/sessions", headers: host });
    assert.equal(before.statusCode, 401);
    assert.deepEqual((await c.app.inject({ url: "/api/auth", headers: host })).json(), { required: true, authenticated: false });
    assert.equal(await liveStatus(port), 401);

    const wrong = await c.app.inject({ method: "POST", url: "/api/login", headers: host, payload: { password: "faux" } });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.headers["set-cookie"], undefined);

    const login = await c.app.inject({ method: "POST", url: "/api/login", headers: host, payload: { password: "correct horse" } });
    assert.equal(login.statusCode, 200);
    const setCookie = String(login.headers["set-cookie"]);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.doesNotMatch(setCookie, /Secure/, "pas de Secure en HTTP simple");
    const cookie = sessionCookie(login.headers["set-cookie"]);

    const after = await c.app.inject({ url: "/api/sessions", headers: { ...host, cookie } });
    assert.equal(after.statusCode, 200);
    assert.deepEqual((await c.app.inject({ url: "/api/auth", headers: { ...host, cookie } })).json(), { required: true, authenticated: true });
    assert.equal(await liveStatus(port, { cookie }), 101);
    assert.equal(await liveStatus(port, { cookie: "sockpit_session=invente" }), 401);

    // Contournements par l'écriture de l'adresse : la route trouvée compte, pas l'URL reçue.
    for (const url of ["/%61pi/sessions", "/api/%73essions", "/api/sessions/", "/./api/sessions", "/%61pi/auth/../sessions"]) {
      const r = await c.app.inject({ url, headers: host });
      assert.ok(r.statusCode === 401 || r.statusCode === 404, `${url} : ${r.statusCode}`);
    }
    // La page elle-même (fichiers statiques) n'a pas besoin de connexion : seul l'API est protégée.
    const logout = await c.app.inject({ method: "POST", url: "/api/logout", headers: { ...host, cookie } });
    assert.equal(logout.statusCode, 200);
    assert.match(String(logout.headers["set-cookie"]), /Max-Age=0/);
    assert.equal((await c.app.inject({ url: "/api/sessions", headers: { ...host, cookie } })).statusCode, 401, "jeton oublié");
    assert.equal(c.auth.sessions(), 0);
  } finally {
    await c.close();
  }
});

test("avec mot de passe : essais limités par adresse", async () => {
  const { c } = await start({ auth: { password: "secret", maxFailures: 3 } });
  try {
    for (let i = 0; i < 3; i++) {
      const r = await c.app.inject({ method: "POST", url: "/api/login", payload: { password: `faux${i}` } });
      assert.equal(r.statusCode, 401);
    }
    const blocked = await c.app.inject({ method: "POST", url: "/api/login", payload: { password: "secret" } });
    assert.equal(blocked.statusCode, 429, "même le bon mot de passe est refusé pendant le blocage");
    assert.ok(Number(blocked.headers["retry-after"]) > 0);
    const other = await c.app.inject({ method: "POST", url: "/api/login", remoteAddress: "10.0.0.2", payload: { password: "secret" } });
    assert.equal(other.statusCode, 200, "une autre adresse n'est pas bloquée");
  } finally {
    await c.close();
  }
});

test("derrière un proxy HTTPS : cookie Secure", async () => {
  const { c } = await start({ auth: { password: "secret" }, trustProxy: true });
  try {
    const login = await c.app.inject({ method: "POST", url: "/api/login", headers: { "x-forwarded-proto": "https" }, payload: { password: "secret" } });
    assert.equal(login.statusCode, 200);
    assert.match(String(login.headers["set-cookie"]), /; Secure/);
  } finally {
    await c.close();
  }
});

test("en-têtes de sécurité sur chaque réponse", async () => {
  const { c } = await start();
  try {
    const r = await c.app.inject({ url: "/api/state" });
    assert.equal(r.headers["x-content-type-options"], "nosniff");
    assert.equal(r.headers["x-frame-options"], "DENY");
    assert.match(String(r.headers["content-security-policy"]), /frame-ancestors 'none'/);
  } finally {
    await c.close();
  }
});
