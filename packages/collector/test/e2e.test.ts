/**
 * End to end: the real module (on a fake Socket.IO) sends to the real collector, an open
 * page receives detail; the page's button triggers a recording in the module.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { observe } from "@sockpit/agent";
import type { Batch } from "@sockpit/protocol";
import { createCollector } from "../src/collector.js";
import type { LiveMessage } from "../src/live.js";

class FakeSocket extends EventEmitter {
  rooms = new Set<string>();
  private anyIn: ((...a: unknown[]) => void)[] = [];
  constructor(public id: string) { super(); this.rooms.add(id); }
  onAny(fn: (...a: unknown[]) => void) { this.anyIn.push(fn); }
  receive(ev: string) { for (const f of this.anyIn) f(ev, { x: 1 }); }
}

async function until(cond: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(20);
  }
}

test("module → collector → page, then \"record\" button → module", async () => {
  const c = await createCollector({ liveIntervalMs: 20 });
  await c.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (c.app.server.address() as { port: number }).port;

  const adapter = Object.assign(new EventEmitter(), { rooms: new Map(), sids: new Map(), broadcast() {} });
  const nsp = Object.assign(new EventEmitter(), { name: "/", sockets: new Map<string, FakeSocket>(), adapter });
  const io = Object.assign(new EventEmitter(), { of: () => nsp });
  const observer = observe(io, { collectorUrl: `http://127.0.0.1:${port}/ingest`, flushIntervalMs: 20, countersIntervalMs: 100 });

  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`);
  const messages: LiveMessage[] = [];
  ws.on("message", (d) => messages.push(JSON.parse(String(d))));
  try {
    await new Promise((r) => ws.once("open", r));
    // The page is open: the module switches to detail with the next reply.
    await until(() => observer.stats().mode === "detail");
    const a = new FakeSocket("A");
    nsp.sockets.set("A", a);
    nsp.emit("connection", a);
    a.receive("move");
    const batches = () => messages.flatMap((m) => (m.type === "batches" ? m.batches : m.type === "hello" ? m.history : [])) as Batch[];
    await until(() => batches().some((b) => b.events.some((e) => e.k === "in" && e.ev === "move")));
    assert.ok(batches().some((b) => b.snapshot), "snapshot received by the page");

    await fetch(`http://127.0.0.1:${port}/api/trigger?reason=test`, { method: "POST" });
    await until(() => batches().some((b) => b.events.some((e) => e.k === "trigger" && e.reason === "test" && e.source === "collector")));
    assert.equal(c.stats().agents[0].gaps, 0);

    ws.close();
    await until(() => observer.stats().mode === "watch" || observer.stats().triggers > 0);
  } finally {
    ws.close();
    await observer.stop();
    await c.close();
  }
});

test("burst of the same error under traffic: one session, the next ones counted, no buffer sent again", async () => {
  const c = await createCollector({ liveIntervalMs: 20, triggerAfterMs: 150 });
  await c.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (c.app.server.address() as { port: number }).port;
  const adapter = Object.assign(new EventEmitter(), { rooms: new Map(), sids: new Map(), broadcast() {} });
  const nsp = Object.assign(new EventEmitter(), { name: "/", sockets: new Map<string, FakeSocket>(), adapter });
  const io = Object.assign(new EventEmitter(), { of: () => nsp });
  // No page open: the module is idle and keeps its last seconds in memory.
  const observer = observe(io, { collectorUrl: `http://127.0.0.1:${port}/ingest`, flushIntervalMs: 20, countersIntervalMs: 50, recordMs: 100 });
  try {
    const a = new FakeSocket("A");
    nsp.sockets.set("A", a);
    nsp.emit("connection", a);
    for (let i = 0; i < 500; i++) a.receive("move");
    // The game fails on every message for a while.
    const stopAt = Date.now() + 600;
    while (Date.now() < stopAt) {
      for (let i = 0; i < 20; i++) {
        a.receive("move");
        observer.trigger(`TypeError: cannot read 'hp' of player ${i}`);
      }
      await sleep(10);
    }
    await until(() => c.sessions.list().some((s) => s.endedAt !== null) && observer.stats().mode === "watch", 5_000);
    await sleep(150); // last counts
    const sessions = c.sessions.list();
    assert.equal(sessions.length, 1, "a single recording");
    const st = observer.stats();
    assert.equal(st.triggers, 1, "the module recorded once");
    assert.ok(st.triggersGrouped > 500, `repeats grouped by the module (${st.triggersGrouped})`);
    assert.equal(sessions[0].occurrences, st.triggers + st.triggersGrouped, "every occurrence counted by the collector");
    const storedMoves = c.sessions.db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'in'").get() as { n: number };
    assert.ok(storedMoves.n >= 500, "the 30 s before the first error are in the session");
  } finally {
    await observer.stop();
    await c.close();
  }
});
