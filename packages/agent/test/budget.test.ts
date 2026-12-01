/**
 * Cost ceiling: the module estimates its own cost and, above the ceiling, cuts network writes,
 * then the cause → effect link; it restores them when the load drops.
 * Load is simulated by a transport that keeps the CPU busy on each batch (time counted
 * by the module as batch preparation).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { observe, type Batch } from "../src/index.js";

type Fn = (...a: any[]) => void;

/** Minimal engine.io connection: send queue and transport. */
class FakeConn extends EventEmitter {
  writeBuffer: unknown[] = [];
  transport = Object.assign(new EventEmitter(), { writable: true });
}

class FakeSocket extends EventEmitter {
  rooms = new Set<string>();
  conn = new FakeConn();
  private anyIn: Fn[] = [];
  constructor(public id: string) { super(); this.rooms.add(id); }
  onAny(fn: Fn) { this.anyIn.push(fn); }
  receive(ev: string) { for (const f of this.anyIn) f(ev); this.dispatch([ev]); }
  dispatch(event: unknown[]) { process.nextTick(() => this.emit(...(event as [string]))); }
}

class FakeNamespace extends EventEmitter {
  name = "/";
  sockets = new Map<string, FakeSocket>();
  adapter = Object.assign(new EventEmitter(), { rooms: new Map(), sids: new Map(), broadcast() {} });
  connect(id: string) {
    const s = new FakeSocket(id);
    this.sockets.set(id, s);
    this.emit("connection", s);
    return s;
  }
}

class FakeServer extends EventEmitter {
  nsp = new FakeNamespace();
  of() { return this.nsp; }
}

function busy(ms: number) {
  const end = performance.now() + ms;
  while (performance.now() < end) { /* simulated load */ }
}

async function until(cond: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(10);
  }
}

test("ceiling: cuts network writes then the cause, restores them when the load drops", async () => {
  const io = new FakeServer();
  const batches: Batch[] = [];
  let load = 10; // ms of CPU per batch, every ~20 ms: well above 3%
  const observer = observe(io, {
    mode: "detail",
    flushIntervalMs: 20,
    countersIntervalMs: 20,
    budget: { maxCpu: 0.03, windowMs: 150, holdMs: 200 },
    transport: (b) => { batches.push(b); busy(load); },
  });
  try {
    const a = io.nsp.connect("A");
    assert.equal(a.conn.listenerCount("packetCreate"), 1, "network writes tracked at first");

    await until(() => observer.stats().shed.length === 2);
    assert.deepEqual(observer.stats().shed, ["wire", "cause"], "network writes are cut first");
    assert.ok(observer.stats().cpu > 3, `estimated cost ${observer.stats().cpu}%`);
    assert.equal(a.conn.listenerCount("packetCreate"), 0, "per-packet listeners removed");
    assert.equal(a.conn.transport.listenerCount("drain"), 0);
    const loaded = batches.findLast((b) => b.counters)!.counters!;
    assert.deepEqual(loaded.load?.shed, ["wire", "cause"], "reported in the counters");

    // Cause cut: the incoming message no longer carries an id.
    a.receive("move");
    await until(() => batches.some((b) => b.events.some((e) => e.k === "in")));
    const inbound = batches.flatMap((b) => b.events).find((e) => e.k === "in")!;
    assert.equal((inbound as { id?: number }).id, undefined);

    // The load drops: restored in reverse order.
    load = 0;
    await until(() => observer.stats().shed.length === 1);
    assert.deepEqual(observer.stats().shed, ["wire"], "the cause comes back first");
    assert.equal(a.conn.listenerCount("packetCreate"), 0, "network writes stay cut");
    await until(() => observer.stats().shed.length === 0);
    assert.equal(a.conn.listenerCount("packetCreate"), 1);
    assert.equal(a.conn.transport.listenerCount("drain"), 1);
    a.receive("move");
    await until(() => batches.flatMap((b) => b.events).filter((e) => e.k === "in").length === 2);
    const again = batches.flatMap((b) => b.events).filter((e) => e.k === "in")[1];
    assert.equal(typeof (again as { id?: number }).id, "number", "cause → effect link restored");
    await until(() => batches.at(-1)!.counters !== undefined);
    assert.equal(batches.findLast((b) => b.counters)!.counters!.load?.shed, undefined);
  } finally {
    await observer.stop();
  }
});

test("ceiling: nothing cut below the ceiling; can be disabled", async () => {
  const io = new FakeServer();
  const batches: Batch[] = [];
  const observer = observe(io, {
    mode: "detail", flushIntervalMs: 20, countersIntervalMs: 20,
    budget: { windowMs: 500 }, transport: (b) => { batches.push(b); },
  });
  const a = io.nsp.connect("A");
  for (let i = 0; i < 40; i++) {
    for (let j = 0; j < 20; j++) a.receive("move");
    await sleep(25);
  }
  await observer.stop();
  assert.deepEqual(observer.stats().shed, []);
  const load = batches.findLast((b) => b.counters)!.counters!.load!;
  assert.equal(typeof load.cpu, "number");
  assert.ok(load.cpu < 3, `estimated cost ${load.cpu}%`);
  assert.equal(load.shed, undefined);

  const io2 = new FakeServer();
  const batches2: Batch[] = [];
  const off = observe(io2, { mode: "detail", flushIntervalMs: 20, countersIntervalMs: 20, budget: false, transport: (b) => { batches2.push(b); } });
  await sleep(60);
  await off.stop();
  assert.ok(batches2.some((b) => b.counters));
  assert.ok(batches2.every((b) => b.counters?.load === undefined), "no load field without a ceiling");
});

test("ceiling: without cause or network writes, nothing to cut", async () => {
  const io = new FakeServer();
  let load = 10;
  const observer = observe(io, {
    mode: "detail", flushIntervalMs: 20, countersIntervalMs: 20, cause: false, wire: false,
    budget: { windowMs: 100, holdMs: 150 },
    transport: () => { busy(load); },
  });
  try {
    // Neither cause nor network writes: nothing to cut, nothing reported, no error.
    await sleep(400);
    assert.deepEqual(observer.stats().shed, []);
    assert.ok(observer.stats().cpu > 3);
  } finally {
    load = 0;
    await observer.stop();
  }
});
