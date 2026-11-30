/**
 * Plafond de coût : le module estime son propre coût et coupe l'écriture sur le réseau, puis
 * l'écriture sur le réseau, au-delà du plafond ; il les rétablit quand la charge baisse.
 * La charge est simulée par un transport qui occupe le processeur à chaque lot (temps compté
 * par le module comme préparation du lot).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { observe, type Batch } from "../src/index.js";

type Fn = (...a: any[]) => void;

/** Connexion engine.io minimale : file d'envoi et transport. */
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
  while (performance.now() < end) { /* charge simulée */ }
}

async function until(cond: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("délai dépassé");
    await sleep(10);
  }
}

test("plafond : coupe l'écriture sur le réseau puis la cause, les rétablit quand la charge baisse", async () => {
  const io = new FakeServer();
  const batches: Batch[] = [];
  let load = 10; // ms de processeur par lot, toutes les ~20 ms : bien au-delà de 3 %
  const observer = observe(io, {
    mode: "detail",
    flushIntervalMs: 20,
    countersIntervalMs: 20,
    budget: { maxCpu: 0.03, windowMs: 150, holdMs: 200 },
    transport: (b) => { batches.push(b); busy(load); },
  });
  try {
    const a = io.nsp.connect("A");
    assert.equal(a.conn.listenerCount("packetCreate"), 1, "écriture sur le réseau suivie au départ");

    await until(() => observer.stats().shed.length === 2);
    assert.deepEqual(observer.stats().shed, ["wire", "cause"], "l'écriture sur le réseau est coupée d'abord");
    assert.ok(observer.stats().cpu > 3, `coût estimé ${observer.stats().cpu} %`);
    assert.equal(a.conn.listenerCount("packetCreate"), 0, "écouteurs par paquet retirés");
    assert.equal(a.conn.transport.listenerCount("drain"), 0);
    const loaded = batches.findLast((b) => b.counters)!.counters!;
    assert.deepEqual(loaded.load?.shed, ["wire", "cause"], "signalé dans les compteurs");

    // Cause coupée : le message entrant ne porte plus d'id.
    a.receive("move");
    await until(() => batches.some((b) => b.events.some((e) => e.k === "in")));
    const inbound = batches.flatMap((b) => b.events).find((e) => e.k === "in")!;
    assert.equal((inbound as { id?: number }).id, undefined);

    // La charge baisse : rétablissement dans l'ordre inverse.
    load = 0;
    await until(() => observer.stats().shed.length === 1);
    assert.deepEqual(observer.stats().shed, ["wire"], "la cause revient d'abord");
    assert.equal(a.conn.listenerCount("packetCreate"), 0, "l'écriture sur le réseau reste coupée");
    await until(() => observer.stats().shed.length === 0);
    assert.equal(a.conn.listenerCount("packetCreate"), 1);
    assert.equal(a.conn.transport.listenerCount("drain"), 1);
    a.receive("move");
    await until(() => batches.flatMap((b) => b.events).filter((e) => e.k === "in").length === 2);
    const again = batches.flatMap((b) => b.events).filter((e) => e.k === "in")[1];
    assert.equal(typeof (again as { id?: number }).id, "number", "lien cause → effet rétabli");
    await until(() => batches.at(-1)!.counters !== undefined);
    assert.equal(batches.findLast((b) => b.counters)!.counters!.load?.shed, undefined);
  } finally {
    await observer.stop();
  }
});

test("plafond : rien de coupé sous le plafond ; désactivable", async () => {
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
  assert.ok(load.cpu < 3, `coût estimé ${load.cpu} %`);
  assert.equal(load.shed, undefined);

  const io2 = new FakeServer();
  const batches2: Batch[] = [];
  const off = observe(io2, { mode: "detail", flushIntervalMs: 20, countersIntervalMs: 20, budget: false, transport: (b) => { batches2.push(b); } });
  await sleep(60);
  await off.stop();
  assert.ok(batches2.some((b) => b.counters));
  assert.ok(batches2.every((b) => b.counters?.load === undefined), "pas de champ load sans plafond");
});

test("plafond : sans cause ni écriture sur le réseau, rien à couper", async () => {
  const io = new FakeServer();
  let load = 10;
  const observer = observe(io, {
    mode: "detail", flushIntervalMs: 20, countersIntervalMs: 20, cause: false, wire: false,
    budget: { windowMs: 100, holdMs: 150 },
    transport: () => { busy(load); },
  });
  try {
    // Ni cause ni écriture sur le réseau : rien à couper, rien de signalé, aucune erreur.
    await sleep(400);
    assert.deepEqual(observer.stats().shed, []);
    assert.ok(observer.stats().cpu > 3);
  } finally {
    load = 0;
    await observer.stop();
  }
});
