/**
 * De bout en bout : le vrai module (sur un faux Socket.IO) envoie au vrai collecteur, une page
 * ouverte reçoit le détail ; le bouton de la page déclenche un enregistrement dans le module.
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
    if (Date.now() > end) throw new Error("délai dépassé");
    await sleep(20);
  }
}

test("module → collecteur → page, puis bouton « enregistrer » → module", async () => {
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
    // La page est ouverte : le module passe en détail à la réponse suivante.
    await until(() => observer.stats().mode === "detail");
    const a = new FakeSocket("A");
    nsp.sockets.set("A", a);
    nsp.emit("connection", a);
    a.receive("move");
    const batches = () => messages.flatMap((m) => (m.type === "batches" ? m.batches : m.type === "hello" ? m.history : [])) as Batch[];
    await until(() => batches().some((b) => b.events.some((e) => e.k === "in" && e.ev === "move")));
    assert.ok(batches().some((b) => b.snapshot), "instantané reçu par la page");

    await fetch(`http://127.0.0.1:${port}/api/trigger?reason=essai`, { method: "POST" });
    await until(() => batches().some((b) => b.events.some((e) => e.k === "trigger" && e.reason === "essai" && e.source === "collector")));
    assert.equal(c.stats().agents[0].gaps, 0);

    ws.close();
    await until(() => observer.stats().mode === "watch" || observer.stats().triggers > 0);
  } finally {
    ws.close();
    await observer.stop();
    await c.close();
  }
});
