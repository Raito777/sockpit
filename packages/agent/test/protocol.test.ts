/**
 * Conformité : les lots réellement produits par le module (veille, détail, déclenchement,
 * plafond) passent le schéma TypeBox de @sockpit/protocol.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Check, Errors } from "typebox/value";
import { BatchSchema } from "@sockpit/protocol";
import { observe, type Batch } from "../src/index.js";

class FakeSocket extends EventEmitter {
  rooms = new Set<string>();
  data = { name: "Alice" };
  private anyIn: ((...a: unknown[]) => void)[] = [];
  private anyOut: ((...a: unknown[]) => void)[] = [];
  constructor(public id: string) { super(); this.rooms.add(id); }
  onAny(fn: (...a: unknown[]) => void) { this.anyIn.push(fn); }
  onAnyOutgoing(fn: (...a: unknown[]) => void) { this.anyOut.push(fn); }
  receive(ev: string, ...args: unknown[]) { for (const f of this.anyIn) f(ev, ...args); this.dispatch([ev, ...args]); }
  dispatch(event: unknown[]) { process.nextTick(() => this.emit(...(event as [string]))); }
  send(ev: string) { for (const f of this.anyOut) f(ev, { ok: 1 }); }
}

test("les lots du module sont conformes au schéma v1", async () => {
  const adapter = Object.assign(new EventEmitter(), {
    rooms: new Map<string, Set<string>>(), sids: new Map<string, Set<string>>(),
    broadcast(_packet: unknown, _opts: unknown) {},
  });
  const nsp = Object.assign(new EventEmitter(), { name: "/", sockets: new Map<string, FakeSocket>(), adapter });
  const io = Object.assign(new EventEmitter(), { of: () => nsp });
  const batches: Batch[] = [];
  const observer = observe(io, {
    flushIntervalMs: 60_000, countersIntervalMs: 0, label: (s) => s.data?.name,
    transport: (b) => { batches.push(b); return batches.length === 2 ? { detail: true } : undefined; },
  });
  const a = new FakeSocket("A");
  nsp.sockets.set("A", a);
  adapter.rooms.set("A", new Set(["A"]));
  adapter.sids.set("A", new Set(["A"]));
  nsp.emit("connection", a);
  a.on("move", () => a.send("pong"));
  await observer.flush(); // veille : compteurs seulement
  a.receive("move", { x: 1 });
  adapter.emit("join-room", "room-1", "A");
  nsp.adapter.broadcast({ data: ["state", { x: 1 }] }, { rooms: new Set(["room-1"]), except: new Set(["A"]) });
  await new Promise((r) => setImmediate(r));
  observer.trigger("essai"); // envoie les dernières secondes gardées en veille (connect compris)
  await new Promise((r) => setImmediate(r));
  await observer.flush();
  a.receive("move", { x: 2 });
  await new Promise((r) => setImmediate(r));
  await observer.flush();
  nsp.sockets.delete("A");
  a.emit("disconnect", "transport close");
  await observer.stop();

  assert.ok(batches.length >= 3);
  const kinds = new Set(batches.flatMap((b) => b.events.map((e) => e.k)));
  for (const k of ["connect", "in", "out", "bcast", "join", "trigger", "disconnect"]) assert.ok(kinds.has(k as never), `${k} présent`);
  assert.ok(batches.some((b) => b.counters?.load), "compteurs avec load");
  for (const b of batches) {
    assert.ok(Check(BatchSchema, b), JSON.stringify([...Errors(BatchSchema, b)].slice(0, 3)));
  }
});
