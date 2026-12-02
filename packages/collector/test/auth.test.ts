/** Page access: local host names without a password, login with a password, origin, headers. */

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

/** Opens /live; returns the HTTP code of the refusal, or 101 if the connection opens. */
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

test("helpers: host name, local host, cookie", () => {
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

test("without a password: local host names only (network, DNS rebinding)", async () => {
  const { c, port } = await start({ auth: { allowedHosts: ["sockpit.lan"] } });
  try {
    const ok = await c.app.inject({ url: "/api/sessions", headers: { host: "localhost:4700" } });
    assert.equal(ok.statusCode, 200);
    const lan = await c.app.inject({ url: "/api/sessions", headers: { host: "192.168.1.10:4700" } });
    assert.equal(lan.statusCode, 403);
    assert.match(lan.json().error, /SOCKPIT_PASSWORD/);
    assert.equal(lan.json().localOnly, true, "the page explains the refusal");
    const rebinding = await c.app.inject({ url: "/api/state", headers: { host: "attaquant.example:4700" } });
    assert.equal(rebinding.statusCode, 403);
    const extra = await c.app.inject({ url: "/api/sessions", headers: { host: "sockpit.lan" } });
    assert.equal(extra.statusCode, 200, "host name added by SOCKPIT_HOSTS");
    const auth = await c.app.inject({ url: "/api/auth" });
    assert.deepEqual(auth.json(), { required: false, authenticated: true });
    assert.equal(await liveStatus(port), 101);
    assert.equal(await liveStatus(port, { host: "192.168.1.10" }), 403);
    // What has its own protection is not affected.
    const ingest = await c.app.inject({ method: "POST", url: "/ingest", headers: { host: "sockpit:4700" }, payload: { v: 1 } });
    assert.equal(ingest.statusCode, 400, "/ingest: refused by the schema, not by page access");
  } finally {
    await c.close();
  }
});

test("another origin can neither call the API nor open the live feed (CSRF, WebSocket)", async () => {
  const { c, port } = await start();
  try {
    const csrf = await c.app.inject({ method: "POST", url: "/api/sessions/record", headers: { origin: "https://attaquant.example" } });
    assert.equal(csrf.statusCode, 403);
    assert.equal(c.sessions.list().length, 0, "no recording started");
    const same = await c.app.inject({ method: "POST", url: "/api/sessions/record", headers: { host: "localhost:4700", origin: "http://localhost:4700" } });
    assert.equal(same.statusCode, 200);
    assert.equal(await liveStatus(port, { origin: "https://attaquant.example" }), 403);
    assert.equal(await liveStatus(port, { origin: `http://127.0.0.1:${port}` }), 101);
  } finally {
    await c.close();
  }
});

test("with a password: login, cookie, live feed, logout", async () => {
  const { c, port } = await start({ auth: { password: "correct horse" } });
  try {
    // The password also opens access beyond local names.
    const host = { host: "sockpit.example.com" };
    const before = await c.app.inject({ url: "/api/sessions", headers: host });
    assert.equal(before.statusCode, 401);
    assert.deepEqual((await c.app.inject({ url: "/api/auth", headers: host })).json(), { required: true, authenticated: false });
    assert.equal(await liveStatus(port), 401);

    const wrong = await c.app.inject({ method: "POST", url: "/api/login", headers: host, payload: { password: "wrong" } });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.headers["set-cookie"], undefined);

    const login = await c.app.inject({ method: "POST", url: "/api/login", headers: host, payload: { password: "correct horse" } });
    assert.equal(login.statusCode, 200);
    const setCookie = String(login.headers["set-cookie"]);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.doesNotMatch(setCookie, /Secure/, "no Secure over plain HTTP");
    const cookie = sessionCookie(login.headers["set-cookie"]);

    const after = await c.app.inject({ url: "/api/sessions", headers: { ...host, cookie } });
    assert.equal(after.statusCode, 200);
    assert.deepEqual((await c.app.inject({ url: "/api/auth", headers: { ...host, cookie } })).json(), { required: true, authenticated: true });
    assert.equal(await liveStatus(port, { cookie }), 101);
    assert.equal(await liveStatus(port, { cookie: "sockpit_session=invente" }), 401);

    // Bypasses through how the address is written: the matched route counts, not the received URL.
    for (const url of ["/%61pi/sessions", "/api/%73essions", "/api/sessions/", "/./api/sessions", "/%61pi/auth/../sessions"]) {
      const r = await c.app.inject({ url, headers: host });
      assert.ok(r.statusCode === 401 || r.statusCode === 404, `${url} : ${r.statusCode}`);
    }
    // The page itself (static files) needs no login: only the API is protected.
    const logout = await c.app.inject({ method: "POST", url: "/api/logout", headers: { ...host, cookie } });
    assert.equal(logout.statusCode, 200);
    assert.match(String(logout.headers["set-cookie"]), /Max-Age=0/);
    assert.equal((await c.app.inject({ url: "/api/sessions", headers: { ...host, cookie } })).statusCode, 401, "token forgotten");
    assert.equal(c.auth.sessions(), 0);
  } finally {
    await c.close();
  }
});

test("with a password: attempts limited per address", async () => {
  const { c } = await start({ auth: { password: "secret", maxFailures: 3 } });
  try {
    for (let i = 0; i < 3; i++) {
      const r = await c.app.inject({ method: "POST", url: "/api/login", payload: { password: `wrong${i}` } });
      assert.equal(r.statusCode, 401);
      assert.equal(r.json().triesLeft, 2 - i, "the page says how many tries are left");
    }
    const blocked = await c.app.inject({ method: "POST", url: "/api/login", payload: { password: "secret" } });
    assert.equal(blocked.statusCode, 429, "even the right password is refused while blocked");
    assert.ok(Number(blocked.headers["retry-after"]) > 0);
    assert.ok(blocked.json().retryAfterMs > 14 * 60_000, "and how long to wait");
    const other = await c.app.inject({ method: "POST", url: "/api/login", remoteAddress: "10.0.0.2", payload: { password: "secret" } });
    assert.equal(other.statusCode, 200, "another address is not blocked");
  } finally {
    await c.close();
  }
});

test("behind an HTTPS proxy: Secure cookie", async () => {
  const { c } = await start({ auth: { password: "secret" }, trustProxy: true });
  try {
    const login = await c.app.inject({ method: "POST", url: "/api/login", headers: { "x-forwarded-proto": "https" }, payload: { password: "secret" } });
    assert.equal(login.statusCode, 200);
    assert.match(String(login.headers["set-cookie"]), /; Secure/);
  } finally {
    await c.close();
  }
});

test("security headers on every response", async () => {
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
