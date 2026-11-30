/** Collecteur : réception validée, jeton, boîte noire, pages en direct, déclenchement, page servie. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import type { Batch, ObsEvent } from "@sockpit/protocol";
import { createCollector, type CollectorOptions } from "../src/collector.js";
import type { LiveMessage } from "../src/live.js";

const agent = { id: "jeu:1", host: "jeu", pid: 1, lib: "socket.io" };
const batch = (seq: number, events: ObsEvent[] = [], extra: Partial<Batch> = {}): Batch =>
  ({ v: 1, agent, seq, t: Date.now(), mode: "watch", dropped: 0, events, ...extra });
const ev = (t = Date.now()): ObsEvent => ({ k: "in", t, ns: "/", sid: "A", ev: "move", bytes: 10 });

async function start(opts: CollectorOptions = {}) {
  const c = await createCollector({ liveIntervalMs: 20, ...opts });
  await c.app.listen({ port: 0, host: "127.0.0.1" });
  const addr = c.app.server.address() as { port: number };
  return { c, base: `http://127.0.0.1:${addr.port}`, ws: `ws://127.0.0.1:${addr.port}/live` };
}

function openPage(url: string) {
  const ws = new WebSocket(url);
  const messages: LiveMessage[] = [];
  ws.on("message", (d) => messages.push(JSON.parse(String(d))));
  return { ws, messages, opened: new Promise((r) => ws.once("open", r)) };
}

async function until(cond: () => boolean, ms = 3_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("délai dépassé");
    await sleep(10);
  }
}

test("lots validés par le schéma ; instantané demandé à un agent inconnu", async () => {
  const { c } = await start();
  try {
    const bad = await c.app.inject({ method: "POST", url: "/ingest", payload: { v: 2, agent } });
    assert.equal(bad.statusCode, 400);
    const badEvent = await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0, [{ k: "in", t: 1 } as never]) });
    assert.equal(badEvent.statusCode, 400);
    const first = await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0, [ev()]) });
    assert.equal(first.statusCode, 200);
    assert.deepEqual(first.json(), { snapshot: true });
    const second = await c.app.inject({ method: "POST", url: "/ingest", payload: batch(1) });
    assert.deepEqual(second.json(), {}, "personne ne regarde : veille");
    await c.app.inject({ method: "POST", url: "/ingest", payload: batch(5) });
    assert.equal(c.stats().agents[0].gaps, 1, "trou de séquence compté");
  } finally {
    await c.close();
  }
});

test("jeton exigé quand SOCKPIT_TOKEN est défini", async () => {
  const { c } = await start({ token: "secret" });
  try {
    assert.equal((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0) })).statusCode, 401);
    assert.equal((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0), headers: { authorization: "Bearer faux" } })).statusCode, 401);
    assert.equal((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0), headers: { authorization: "Bearer secret" } })).statusCode, 200);
    assert.equal(c.stats().rejected, 2);
  } finally {
    await c.close();
  }
});

test("lot trop gros refusé", async () => {
  const { c } = await start({ bodyLimit: 2_000 });
  try {
    const events = Array.from({ length: 100 }, () => ev());
    assert.equal((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0, events) })).statusCode, 413);
  } finally {
    await c.close();
  }
});

test("une page ouverte : historique, puis lots en direct ; le module passe en détail tant qu'elle reste", async () => {
  const { c, ws: url } = await start({ historyMs: 10_000 });
  try {
    await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0, [ev()]) });
    const page = openPage(url);
    await page.opened;
    await until(() => page.messages.length > 0);
    const hello = page.messages[0];
    assert.equal(hello.type, "hello");
    assert.equal(hello.type === "hello" && hello.history.length, 1);
    assert.equal(hello.type === "hello" && hello.agents[0].agent.id, "jeu:1");

    const r = await c.app.inject({ method: "POST", url: "/ingest", payload: batch(1, [ev(), ev()]) });
    assert.deepEqual(r.json(), { detail: true });
    await until(() => page.messages.some((m) => m.type === "batches"));
    const live = page.messages.find((m) => m.type === "batches")!;
    assert.equal(live.type === "batches" && live.batches[0].events.length, 2);

    page.ws.close();
    await until(() => c.viewers() === 0);
    assert.deepEqual((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(2) })).json(), {}, "page fermée : retour en veille");
  } finally {
    await c.close();
  }
});

test("bouton « enregistrer » : déclenchement transmis une fois à chaque agent", async () => {
  const { c } = await start();
  try {
    await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0) });
    const t = await c.app.inject({ method: "POST", url: "/api/trigger?reason=" + encodeURIComponent("bug du lobby") });
    assert.deepEqual(t.json(), { agents: 1, reason: "bug du lobby" });
    assert.deepEqual((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(1) })).json(), { trigger: "bug du lobby" });
    assert.deepEqual((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(2) })).json(), {});
    const long = await c.app.inject({ method: "POST", url: "/api/trigger?reason=" + "x".repeat(300) });
    assert.equal(long.statusCode, 400);
  } finally {
    await c.close();
  }
});

test("boîte noire bornée en durée et en événements", async () => {
  const { c } = await start({ blackBoxMs: 100, maxEvents: 50 });
  try {
    for (let i = 0; i < 10; i++) await c.app.inject({ method: "POST", url: "/ingest", payload: batch(i, Array.from({ length: 10 }, () => ev())) });
    assert.ok(c.stats().storedEvents <= 50, `${c.stats().storedEvents} événements gardés`);
    await sleep(150);
    await c.app.inject({ method: "POST", url: "/ingest", payload: batch(10, [ev()]) });
    assert.equal(c.stats().storedEvents, 1);
  } finally {
    await c.close();
  }
});

test("la page compilée est servie à la racine", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sockpit-web-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Sockpit</title>");
  const { c } = await start({ webRoot: dir });
  try {
    const res = await c.app.inject({ method: "GET", url: "/" });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Sockpit/);
    const state = await c.app.inject({ method: "GET", url: "/api/state" });
    assert.equal(state.json().viewers, 0);
  } finally {
    await c.close();
  }
});
