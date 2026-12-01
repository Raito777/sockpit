/** Collector: validated reception, token, black box, live pages, trigger, served page. */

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

const agent = { id: "game:1", host: "game", pid: 1, lib: "socket.io" };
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
    if (Date.now() > end) throw new Error("timed out");
    await sleep(10);
  }
}

test("batches validated by the schema; snapshot requested from an unknown agent", async () => {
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
    assert.deepEqual(second.json(), {}, "nobody watching: idle");
    await c.app.inject({ method: "POST", url: "/ingest", payload: batch(5) });
    assert.equal(c.stats().agents[0].gaps, 1, "sequence gap counted");
  } finally {
    await c.close();
  }
});

test("token required when SOCKPIT_TOKEN is set", async () => {
  const { c } = await start({ token: "secret" });
  try {
    assert.equal((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0) })).statusCode, 401);
    assert.equal((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0), headers: { authorization: "Bearer wrong" } })).statusCode, 401);
    assert.equal((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0), headers: { authorization: "Bearer secret" } })).statusCode, 200);
    assert.equal(c.stats().rejected, 2);
  } finally {
    await c.close();
  }
});

test("batch too large refused", async () => {
  const { c } = await start({ bodyLimit: 2_000 });
  try {
    const events = Array.from({ length: 100 }, () => ev());
    assert.equal((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0, events) })).statusCode, 413);
  } finally {
    await c.close();
  }
});

test("an open page: history, then live batches; the module switches to detail while it stays", async () => {
  const { c, ws: url } = await start({ historyMs: 10_000 });
  try {
    await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0, [ev()]) });
    const page = openPage(url);
    await page.opened;
    await until(() => page.messages.length > 0);
    const hello = page.messages[0];
    assert.equal(hello.type, "hello");
    assert.equal(hello.type === "hello" && hello.history.length, 1);
    assert.equal(hello.type === "hello" && hello.agents[0].agent.id, "game:1");

    const r = await c.app.inject({ method: "POST", url: "/ingest", payload: batch(1, [ev(), ev()]) });
    assert.deepEqual(r.json(), { detail: true });
    await until(() => page.messages.some((m) => m.type === "batches"));
    const live = page.messages.find((m) => m.type === "batches")!;
    assert.equal(live.type === "batches" && live.batches[0].events.length, 2);

    page.ws.close();
    await until(() => c.viewers() === 0);
    assert.deepEqual((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(2) })).json(), {}, "page closed: back to idle");
  } finally {
    await c.close();
  }
});

test("\"record\" button: trigger passed on once to each agent", async () => {
  const { c } = await start();
  try {
    await c.app.inject({ method: "POST", url: "/ingest", payload: batch(0) });
    const t = await c.app.inject({ method: "POST", url: "/api/trigger?reason=" + encodeURIComponent("lobby bug") });
    assert.deepEqual(t.json(), { agents: 1, reason: "lobby bug" });
    assert.deepEqual((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(1) })).json(), { trigger: "lobby bug" });
    assert.deepEqual((await c.app.inject({ method: "POST", url: "/ingest", payload: batch(2) })).json(), {});
    const long = await c.app.inject({ method: "POST", url: "/api/trigger?reason=" + "x".repeat(300) });
    assert.equal(long.statusCode, 400);
  } finally {
    await c.close();
  }
});

test("black box bounded in time and events", async () => {
  const { c } = await start({ blackBoxMs: 100, maxEvents: 50 });
  try {
    for (let i = 0; i < 10; i++) await c.app.inject({ method: "POST", url: "/ingest", payload: batch(i, Array.from({ length: 10 }, () => ev())) });
    assert.ok(c.stats().storedEvents <= 50, `${c.stats().storedEvents} events kept`);
    await sleep(150);
    await c.app.inject({ method: "POST", url: "/ingest", payload: batch(10, [ev()]) });
    assert.equal(c.stats().storedEvents, 1);
  } finally {
    await c.close();
  }
});

test("the built page is served at the root", async () => {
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
