/**
 * Module tests on a fake Socket.IO (same shape as Socket.IO 4.x, no dependency).
 * Real behavior is checked by the benchmark (bench/).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { observe, type Batch, type ObsEvent } from "../src/index.js";

type Fn = (...a: any[]) => void;

class FakeSocket extends EventEmitter {
  rooms = new Set<string>();
  data: any = {};
  private anyIn: Fn[] = [];
  private anyOut: Fn[] = [];
  constructor(public id: string, private nsp: FakeNamespace) {
    super();
  }
  onAny(fn: Fn) { this.anyIn.push(fn); }
  offAny(fn: Fn) { this.anyIn = this.anyIn.filter((f) => f !== fn); }
  onAnyOutgoing(fn: Fn) { this.anyOut.push(fn); }
  offAnyOutgoing(fn: Fn) { this.anyOut = this.anyOut.filter((f) => f !== fn); }
  /** message received from the client: onAny listeners, then dispatch() like Socket.IO 4.x */
  receive(ev: string, ...args: unknown[]) { for (const f of this.anyIn) f(ev, ...args); this.dispatch([ev, ...args]); }
  dispatch(event: unknown[]) { process.nextTick(() => { if (event[0] !== "error") this.emit(...(event as [string])); }); }
  /** socket.emit: direct send */
  send(ev: string, ...args: unknown[]) { this.notifyOutgoing({ data: [ev, ...args] }); }
  notifyOutgoing(packet: { data: unknown[] }) { for (const f of this.anyOut) f(...packet.data); }
  join(room: string) { this.nsp.adapter.addAll(this.id, room); this.rooms.add(room); }
  leave(room: string) { this.nsp.adapter.del(this.id, room); this.rooms.delete(room); }
  /** socket.to(room).emit */
  to(room: string) {
    return { emit: (ev: string, ...args: unknown[]) =>
      this.nsp.adapter.broadcast({ data: [ev, ...args] }, { rooms: new Set([room]), except: new Set([this.id]) }) };
  }
  disconnect() {
    for (const r of [...this.rooms]) this.leave(r);
    this.nsp.sockets.delete(this.id);
    this.emit("disconnect", "client namespace disconnect");
  }
}

class FakeAdapter extends EventEmitter {
  rooms = new Map<string, Set<string>>();
  sids = new Map<string, Set<string>>();
  constructor(private nsp: FakeNamespace) { super(); }
  addAll(id: string, room: string) {
    if (!this.rooms.has(room)) this.rooms.set(room, new Set());
    this.rooms.get(room)!.add(id);
    if (!this.sids.has(id)) this.sids.set(id, new Set());
    this.sids.get(id)!.add(room);
    this.emit("join-room", room, id);
  }
  del(id: string, room: string) {
    this.rooms.get(room)?.delete(id);
    this.sids.get(id)?.delete(room);
    this.emit("leave-room", room, id);
  }
  broadcast(packet: { data: unknown[] }, opts: { rooms: Set<string>; except?: Set<string> }) {
    const targets = opts.rooms.size ? [...opts.rooms].flatMap((r) => [...(this.rooms.get(r) ?? [])]) : [...this.sids.keys()];
    for (const id of new Set(targets)) {
      if (opts.except?.has(id)) continue;
      this.nsp.sockets.get(id)?.notifyOutgoing(packet);
    }
  }
}

class FakeNamespace extends EventEmitter {
  sockets = new Map<string, FakeSocket>();
  adapter = new FakeAdapter(this);
  constructor(public name: string) { super(); }
  connect(id: string) {
    const s = new FakeSocket(id, this);
    this.sockets.set(id, s);
    s.join(id); // personal room, like Socket.IO
    this.emit("connection", s);
    return s;
  }
  /** io.to(room).emit */
  to(room: string) {
    return { emit: (ev: string, ...args: unknown[]) => this.adapter.broadcast({ data: [ev, ...args] }, { rooms: new Set([room]) }) };
  }
}

class FakeServer extends EventEmitter {
  nsps = new Map<string, FakeNamespace>();
  of(name: string) {
    if (!this.nsps.has(name)) this.nsps.set(name, new FakeNamespace(name));
    return this.nsps.get(name)!;
  }
}

function setup(opts: Parameters<typeof observe>[1] = {}) {
  const io = new FakeServer();
  const batches: Batch[] = [];
  const observer = observe(io, { mode: "detail", groupNames: "clear", transport: (b) => { batches.push(b); }, flushIntervalMs: 60_000, ...opts });
  const events = () => batches.flatMap((b) => b.events);
  return { io, nsp: io.of("/"), observer, batches, events };
}

const strip = (e: ObsEvent) => { const { t, ...rest } = e; return rest; };

test("captures connections, rooms, incoming messages, direct sends and broadcasts", async () => {
  const { nsp, observer, events } = setup({ label: (s) => s.data?.name });
  const a = nsp.connect("A");
  const b = nsp.connect("B");
  const c = nsp.connect("C");
  a.join("room-1"); b.join("room-1"); c.join("room-2");

  a.receive("move", { x: 1, y: 2 });
  a.to("room-1").emit("state", { x: 1, y: 2 });   // player → room, sender excluded
  nsp.to("room-1").emit("tick", { t: 1 });          // server → room
  c.send("pong-me", { t: 1 });                      // server → one player
  b.leave("room-1");
  c.disconnect();

  await observer.flush();
  const got = events().map(strip);

  assert.deepEqual(got.filter((e) => e.k === "connect").map((e: any) => e.sid), ["A", "B", "C"]);
  assert.deepEqual(got.filter((e) => e.k === "join"), [
    { k: "join", ns: "/", sid: "A", group: "room-1" },
    { k: "join", ns: "/", sid: "B", group: "room-1" },
    { k: "join", ns: "/", sid: "C", group: "room-2" },
  ], "the personal room is not reported");

  const inbound = got.find((e) => e.k === "in") as any;
  assert.equal(inbound.sid, "A");
  assert.equal(inbound.ev, "move");
  assert.ok(inbound.bytes > 0);

  const bcasts = got.filter((e) => e.k === "bcast") as any[];
  assert.equal(bcasts.length, 2);
  assert.deepEqual([bcasts[0].from, bcasts[0].ev, bcasts[0].groups, bcasts[0].n], ["A", "state", ["room-1"], 1]);
  assert.deepEqual([bcasts[1].from, bcasts[1].ev, bcasts[1].groups, bcasts[1].n], ["server", "tick", ["room-1"], 2]);

  const outs = got.filter((e) => e.k === "out") as any[];
  assert.equal(outs.length, 1, "deliveries of a broadcast are not counted as direct sends");
  assert.deepEqual([outs[0].sid, outs[0].ev], ["C", "pong-me"]);

  assert.ok(got.some((e) => e.k === "leave" && (e as any).sid === "B" && (e as any).group === "room-1"));
  assert.ok(got.some((e) => e.k === "disconnect" && (e as any).sid === "C"));
});

test("the first batch carries a snapshot of the players and their rooms", async () => {
  const { nsp, observer, batches } = setup({ label: (s) => s.data?.name });
  const a = nsp.connect("A");
  a.data.name = "Alice";
  a.join("room-1");
  await observer.flush();
  const snap = batches[0].snapshot!;
  assert.deepEqual(snap.namespaces["/"].sockets, [{ sid: "A", label: "Alice", groups: ["room-1"] }]);
});

test("also observes players already connected when attaching", async () => {
  const io = new FakeServer();
  io.of("/").connect("early");
  const batches: Batch[] = [];
  const observer = observe(io, { mode: "detail", groupNames: "clear", transport: (b) => { batches.push(b); }, flushIntervalMs: 60_000 });
  io.of("/").sockets.get("early")!.receive("hello");
  await observer.flush();
  const evs = batches.flatMap((b) => b.events);
  assert.ok(evs.some((e) => e.k === "connect" && e.sid === "early"));
  assert.ok(evs.some((e) => e.k === "in" && e.sid === "early" && e.ev === "hello"));
});

test("collector down: the game keeps running and losses are counted in the next batch", async () => {
  let fail = true;
  const batches: Batch[] = [];
  const io = new FakeServer();
  const observer = observe(io, { mode: "detail", groupNames: "clear",
    flushIntervalMs: 60_000,
    transport: (b) => { if (fail) throw new Error("down"); batches.push(b); },
  });
  const s = io.of("/").connect("A");
  s.receive("move");
  s.receive("move");
  await observer.flush();          // fails: connect + 2 in lost
  fail = false;
  s.receive("move");
  await observer.flush();
  assert.equal(batches.length, 1);
  assert.equal(batches[0].dropped, 3);
  assert.equal(batches[0].events.length, 1);
  assert.ok(batches[0].snapshot, "snapshot sent again when the collector comes back");
  assert.equal(observer.stats().batchesFailed, 1);
});

test("bounded buffer: beyond maxBuffer, events are dropped and counted", async () => {
  const { nsp, observer, batches } = setup({ maxBuffer: 5 });
  const s = nsp.connect("A");          // 1 event
  for (let i = 0; i < 10; i++) s.receive("move");
  await observer.flush();
  assert.equal(batches[0].events.length, 5);
  assert.equal(batches[0].dropped, 6);
});

test("stop() detaches the module and restores the original broadcast", async () => {
  const { nsp, observer, batches } = setup();
  const original = FakeAdapter.prototype.broadcast;
  await observer.stop();
  assert.equal(nsp.adapter.broadcast, original);
  const before = batches.flatMap((b) => b.events).length;
  nsp.connect("late").receive("move");
  await observer.flush();
  assert.equal(batches.flatMap((b) => b.events).length, before);
});

test("an error in label() does not break the game", async () => {
  const { nsp, observer, events } = setup({ label: () => { throw new Error("boom"); } });
  nsp.connect("A");
  await observer.flush();
  assert.ok(events().some((e) => e.k === "connect" && e.label === undefined));
});

test("the player's name is read after the game's connection handler", async () => {
  const io = new FakeServer();
  const batches: Batch[] = [];
  const observer = observe(io, { mode: "detail", groupNames: "clear", transport: (b) => { batches.push(b); }, flushIntervalMs: 60_000, label: (s) => s.data?.name });
  // The game registers its handler after the module, as in a real server.
  io.of("/").on("connection", (s: FakeSocket) => { s.data.name = "Alice"; });
  io.of("/").connect("A");
  await observer.flush();
  const connect = batches.flatMap((b) => b.events).find((e) => e.k === "connect");
  assert.equal(connect?.k === "connect" && connect.label, "Alice");
});

test("the collector can ask for a snapshot in the next batch", async () => {
  const batches: Batch[] = [];
  let ask = false;
  const io = new FakeServer();
  const observer = observe(io, { mode: "detail", groupNames: "clear",
    flushIntervalMs: 60_000,
    snapshotIntervalMs: 60_000,
    transport: (b) => { batches.push(b); return ask ? { snapshot: true } : undefined; },
  });
  const s = io.of("/").connect("A");
  await observer.flush();                 // 1st batch: snapshot
  s.receive("move"); await observer.flush(); // 2nd batch: no snapshot
  ask = true;
  s.receive("move"); await observer.flush(); // 3rd batch: the collector asks
  ask = false;
  s.receive("move"); await observer.flush(); // 4th batch: snapshot sent
  assert.deepEqual(batches.map((b) => !!b.snapshot), [true, false, false, true]);
});

test("HTTP send: batches received, snapshot request, collector missing", async () => {
  const { createServer } = await import("node:http");
  const received: Batch[] = [];
  let askSnapshot = true;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString()));
      if (askSnapshot) res.writeHead(200, { "content-type": "application/json" }).end('{"snapshot":true}');
      else res.writeHead(204).end();
      askSnapshot = false;
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;

  const io = new FakeServer();
  const observer = observe(io, { mode: "detail", groupNames: "clear", collectorUrl: `http://127.0.0.1:${port}/ingest`, flushIntervalMs: 60_000, snapshotIntervalMs: 60_000 });
  const s = io.of("/").connect("A");
  await observer.flush();                      // initial snapshot; the collector asks for another
  s.receive("move"); await observer.flush();   // snapshot sent again
  s.receive("move"); await observer.flush();   // no more snapshot
  assert.deepEqual(received.map((b) => !!b.snapshot), [true, true, false]);
  assert.equal(received[0].events[0].k, "connect");

  await new Promise<void>((r) => server.close(() => r()));
  s.receive("move"); await observer.flush();   // collector missing: failure counted, no exception
  assert.equal(observer.stats().batchesFailed, 1);
  await observer.stop();
});

test("an adapter replaced after attaching (Redis…) is followed", async () => {
  const { nsp, observer, events } = setup();
  const a = nsp.connect("A");
  const b = nsp.connect("B");
  // Like io.adapter(createAdapter()): Socket.IO reassigns nsp.adapter.
  const next = new FakeAdapter(nsp);
  for (const [room, ids] of nsp.adapter.rooms) for (const id of ids) next.addAll(id, room);
  nsp.adapter = next;
  a.join("room-1"); b.join("room-1");
  a.to("room-1").emit("state", {});
  await observer.flush();
  const got = events();
  assert.ok(got.some((e) => e.k === "join" && e.group === "room-1"), "room joins seen on the new adapter");
  const bcast = got.find((e) => e.k === "bcast");
  assert.ok(bcast && bcast.k === "bcast" && bcast.n === 1 && bcast.from === "A");
  assert.equal(got.filter((e) => e.k === "out").length, 0);
  await observer.stop();
  assert.equal(nsp.adapter, next, "stop() leaves the game's adapter in place");
});

test("observe() called twice on the same server: a single observer", async () => {
  const io = new FakeServer();
  const batches: Batch[] = [];
  const first = observe(io, { mode: "detail", groupNames: "clear", transport: (b) => { batches.push(b); }, flushIntervalMs: 60_000 });
  const second = observe(io, { mode: "detail", groupNames: "clear", transport: () => { throw new Error("must not be used"); } });
  assert.equal(second, first);
  io.of("/").connect("A").receive("move");
  await first.flush();
  assert.equal(batches.flatMap((b) => b.events).filter((e) => e.k === "in").length, 1, "no double counting");
  await first.stop();
  assert.notEqual(observe(io, { mode: "detail", groupNames: "clear", transport: () => {} }), first, "after stop(), attaching again is possible");
});

/* ---------- Hardening (step 3, block A) ---------- */

test("size: bounded cost on hostile data, never an error", async () => {
  const { estimateSize } = await import("../src/size.js");
  const huge: Record<string, number> = {};
  for (let i = 0; i < 500_000; i++) huge[`k${i}`] = i;
  const bigArray = new Array(5_000_000).fill(1);
  const cyclic: any = { a: 1 };
  cyclic.self = cyclic;
  const throwing = { get boom() { throw new Error("getter"); } };
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  for (const v of [huge, bigArray, cyclic, throwing, revoked.proxy]) {
    const n = estimateSize(["ev", v]);
    assert.ok(Number.isFinite(n) && n > 0);
  }

  // Bounded work: count element reads of a huge array and a huge object.
  let reads = 0;
  const countReads = <T extends object>(target: T) =>
    new Proxy(target, { get(t, key, r) { if (typeof key === "string" && key !== "length") reads++; return Reflect.get(t, key, r); } });
  estimateSize(["ev", countReads(bigArray)]);
  assert.ok(reads <= 2_001, `${reads} elements read in an array of 5 million`);
  reads = 0;
  estimateSize(["ev", countReads(huge), countReads(new Array(10_000).fill(0))]);
  assert.ok(reads <= 2_001, `${reads} reads for a budget of 2,000 nodes in total`);
});

test("a failing module listener passes nothing up to the game", async () => {
  const { nsp, observer } = setup();
  const a = nsp.connect("A");
  const hostile = { get x() { throw new Error("game getter"); } };
  assert.doesNotThrow(() => a.receive("move", hostile));
  assert.doesNotThrow(() => a.send("state", hostile));
  await observer.stop();
});

test("a collector asking for a snapshot on every batch is rate-limited", async () => {
  const batches: Batch[] = [];
  const io = new FakeServer();
  const observer = observe(io, { mode: "detail", groupNames: "clear",
    flushIntervalMs: 60_000,
    snapshotIntervalMs: 60_000,
    minSnapshotIntervalMs: 80,
    transport: (b) => { batches.push(b); return { snapshot: true }; },
  });
  const s = io.of("/").connect("A");
  for (let i = 0; i < 10; i++) { s.receive("move"); await observer.flush(); }
  // initial snapshot, then a single requested snapshot within the 80 ms window
  assert.equal(batches.filter((b) => b.snapshot).length, 2);
  await new Promise((r) => setTimeout(r, 100));
  s.receive("move"); await observer.flush();
  assert.ok(batches.at(-1)!.snapshot, "new snapshot allowed after the minimum delay");
  await observer.stop();
});

/* ---------- Light idle mode / detail on demand (step 3, block B) ---------- */

function setupAuto(reply: () => { detail?: boolean; snapshot?: boolean } | undefined, opts: Parameters<typeof observe>[1] = {}) {
  const io = new FakeServer();
  const batches: Batch[] = [];
  const observer = observe(io, { flushIntervalMs: 60_000, countersIntervalMs: 0, ...opts, transport: (b) => { batches.push(b); return reply(); } });
  return { io, nsp: io.of("/"), observer, batches };
}

test("idle: only counters leave, no detail and no snapshot", async () => {
  const { nsp, observer, batches } = setupAuto(() => undefined);
  const a = nsp.connect("A"); const b = nsp.connect("B");
  a.join("room-1"); b.join("room-1");
  a.receive("move", { x: 1 }); a.receive("move", { x: 2 });
  a.to("room-1").emit("state", { x: 2 });
  b.send("pong-me");
  await observer.flush();
  const batch = batches[0];
  assert.equal(batch.mode, "watch");
  assert.deepEqual(batch.events, []);
  assert.equal(batch.snapshot, undefined);
  const c = batch.counters!;
  assert.equal(c.players, 2);
  assert.equal(c.groups, 1, "the personal room is not a group");
  const find = (dir: string, ev: string) => c.types.find((t) => t.dir === dir && t.ev === ev);
  assert.deepEqual([find("in", "move")?.n, find("bcast", "state")?.deliveries, find("out", "pong-me")?.deliveries], [2, 1, 1]);
  assert.equal(observer.stats().mode, "watch");
  await observer.stop();
});

test("the collector asks for detail: snapshot then every event; back to idle afterwards", async () => {
  let admin = false;
  const { nsp, observer, batches } = setupAuto(() => (admin ? { detail: true } : undefined));
  const a = nsp.connect("A");
  a.join("room-1");
  await observer.flush();                         // idle
  admin = true;
  a.receive("move"); await observer.flush();      // the reply switches to detail
  assert.equal(observer.stats().recent, 0, "in detail mode, the last-seconds buffer is released");
  a.receive("move"); await observer.flush();      // detail: snapshot + event
  admin = false;
  a.receive("move"); await observer.flush();      // the reply switches back to idle
  a.receive("move"); await observer.flush();
  assert.deepEqual(batches.map((b) => b.mode), ["watch", "watch", "detail", "detail", "watch"]);
  assert.ok(batches[2].snapshot, "full state when entering detail");
  assert.deepEqual(batches[2].events.map((e) => e.k), ["in"]);
  assert.deepEqual(batches[4].events, []);
  await observer.stop();
});

test("collector down: back to idle", async () => {
  let fail = false;
  const io = new FakeServer();
  const observer = observe(io, { flushIntervalMs: 60_000, countersIntervalMs: 0, transport: () => { if (fail) throw new Error("down"); return { detail: true }; } });
  io.of("/").connect("A");
  await observer.flush();
  assert.equal(observer.stats().mode, "detail");
  fail = true;
  await observer.flush();
  assert.equal(observer.stats().mode, "watch");
  await observer.stop();
});

test("number of types capped, event names truncated", async () => {
  const { nsp, observer, batches } = setupAuto(() => undefined, { maxTypes: 3 });
  const a = nsp.connect("A");
  for (let i = 0; i < 50; i++) a.receive(`ev-${i}`);
  a.receive("x".repeat(10_000));
  await observer.flush();
  const types = batches[0].counters!.types;
  assert.equal(types.length, 4, "3 types + (other)");
  assert.equal(types.find((t) => t.ev === "(other)")?.n, 48);
  assert.ok(types.every((t) => t.ev.length <= 100));
  await observer.stop();
});

/* ---------- Last-seconds buffer and triggers (step 3, block C) ---------- */

test("idle: the buffer keeps the last seconds, bounded in time and bytes", async () => {
  const { nsp, observer } = setupAuto(() => undefined, { recent: { ms: 50 } });
  const a = nsp.connect("A");
  for (let i = 0; i < 10; i++) a.receive("move");
  assert.equal(observer.stats().recent, 11);
  await new Promise((r) => setTimeout(r, 70));
  a.receive("move");
  assert.equal(observer.stats().recent, 1, "events older than 50 ms are forgotten");
  await observer.stop();

  const small = setupAuto(() => undefined, { recent: { maxBytes: 1_200 } });
  const b = small.nsp.connect("B");
  for (let i = 0; i < 100; i++) b.receive("move");
  assert.ok(small.observer.stats().recentBytes <= 1_200);
  assert.equal(small.observer.stats().recent, 6, "~180 bytes estimated per event");
  await small.observer.stop();
});

test("trigger: buffer sent then detail for recordMs, then back to idle", async () => {
  const { nsp, observer, batches } = setupAuto(() => undefined, { recordMs: 60 });
  const a = nsp.connect("A");
  a.receive("move");
  observer.trigger("test");
  await observer.flush();
  const first = batches.find((b) => b.events.length)!;
  assert.equal(first.mode, "detail");
  assert.deepEqual(first.events.map((e) => e.k), ["connect", "in", "trigger"]);
  assert.ok(first.snapshot, "full state with the buffer");
  a.receive("move"); await observer.flush();
  assert.deepEqual(batches.at(-1)!.events.map((e) => e.k), ["in"], "detail during the recording");
  await new Promise((r) => setTimeout(r, 80));
  a.receive("move"); await observer.flush();
  assert.equal(batches.at(-1)!.mode, "watch");
  assert.equal(observer.stats().triggers, 1);
  await observer.stop();
});

/** Distinct reasons with no digit (a digit would make them the same trigger). */
const letters = (i: number) => [...i.toString(26)].map((c) => String.fromCharCode(97 + parseInt(c, 26))).join("");

test("different triggers during a recording: noted without restarting, capped count", async () => {
  const { observer, batches } = setupAuto(() => undefined);
  for (let i = 0; i < 150; i++) observer.trigger(`error ${letters(i)}`);
  await new Promise((r) => setImmediate(r)); // end of the send started by the first trigger
  await observer.flush();
  const triggers = batches.flatMap((b) => b.events).filter((e) => e.k === "trigger");
  assert.equal(triggers.length, 100);
  assert.deepEqual([observer.stats().triggers, observer.stats().triggersSuppressed, observer.stats().triggersGrouped], [1, 50, 0]);
  await observer.stop();
});

test("the same trigger repeated: the first records, the next ones leave grouped with a count", async () => {
  const { nsp, observer, batches } = setupAuto(() => undefined);
  const a = nsp.connect("A");
  a.receive("move");
  for (let i = 0; i < 150; i++) observer.trigger(`Error: player ${i} not found`);
  await new Promise((r) => setImmediate(r));
  await observer.flush();
  const triggers = batches.flatMap((b) => b.events).filter((e) => e.k === "trigger");
  assert.deepEqual(triggers.map((e) => [e.reason, e.count]), [["Error: player 0 not found", undefined], ["Error: player 149 not found", 149]]);
  assert.deepEqual([observer.stats().triggers, observer.stats().triggersGrouped, observer.stats().triggersSuppressed], [1, 149, 0]);
  await observer.stop();
});

test("a repeat after the recording: counted while idle, the buffer is not sent again", async () => {
  const { nsp, observer, batches } = setupAuto(() => undefined, { recordMs: 30 });
  const a = nsp.connect("A");
  observer.trigger("TypeError: x is undefined");
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 40)); // end of the recording
  await observer.flush();
  assert.equal(observer.stats().mode, "watch");
  const sent = batches.length;
  for (let i = 0; i < 5; i++) a.receive("move"); // idle: stays in memory
  observer.trigger("TypeError: x is undefined");
  observer.trigger("TypeError: x is undefined");
  await new Promise((r) => setImmediate(r));
  await observer.flush();
  const after = batches.slice(sent);
  assert.ok(after.every((b) => b.mode === "watch"), "no detail for a repeat");
  assert.deepEqual(after.flatMap((b) => b.events).map((e) => [e.k, e.k === "trigger" ? e.count : undefined]), [["trigger", 2]], "only the count, not the buffer");
  assert.equal(observer.stats().recent, 5, "the last seconds are still kept for another error");
  assert.deepEqual([observer.stats().triggers, observer.stats().triggersGrouped], [1, 2]);
  await observer.stop();
});

test("the same trigger after repeatMs: recorded again", async () => {
  const { nsp, observer, batches } = setupAuto(() => undefined, { recordMs: 10, triggers: { repeatMs: 30 } });
  const a = nsp.connect("A");
  observer.trigger("boom 1");
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 40));
  await observer.flush();
  a.receive("move");
  observer.trigger("boom 2");
  await new Promise((r) => setImmediate(r));
  await observer.flush();
  const kinds = batches.flatMap((b) => b.events).map((e) => (e.k === "trigger" ? `trigger:${e.reason}` : e.k));
  assert.deepEqual(kinds, ["connect", "trigger:boom 1", "in", "trigger:boom 2"]);
  assert.deepEqual([observer.stats().triggers, observer.stats().triggersGrouped], [2, 0]);
  await observer.stop();
});

test("repeatMs: false, and triggers from the collector, are never grouped", async () => {
  const off = setupAuto(() => undefined, { triggers: { repeatMs: false } });
  for (let i = 0; i < 3; i++) off.observer.trigger("same");
  await new Promise((r) => setImmediate(r));
  await off.observer.flush();
  assert.equal(off.batches.flatMap((b) => b.events).filter((e) => e.k === "trigger" && e.count === undefined).length, 3);
  await off.observer.stop();

  const on = setupAuto(() => undefined);
  for (let i = 0; i < 3; i++) on.observer.trigger("button", "collector");
  await new Promise((r) => setImmediate(r));
  await on.observer.flush();
  assert.equal(on.batches.flatMap((b) => b.events).filter((e) => e.k === "trigger" && e.count === undefined).length, 3);
  assert.equal(on.observer.stats().triggersGrouped, 0);
  await on.observer.stop();
});

test("large buffer sent in chunks of 5,000 events", async () => {
  const { nsp, observer, batches } = setupAuto(() => undefined);
  const a = nsp.connect("A");
  for (let i = 0; i < 12_000; i++) a.receive("move");
  observer.trigger("big buffer");
  for (let i = 0; i < 4; i++) await observer.flush();
  const sizes = batches.map((b) => b.events.length).filter(Boolean);
  assert.deepEqual(sizes, [5_000, 5_000, 2_002]);
  await observer.stop();
});

test("anomalies: message too large, burst of abnormal disconnections", async () => {
  const { nsp, observer, batches } = setupAuto(() => undefined, { triggers: { maxMessageBytes: 1_000, disconnectBurst: { min: 3, ratio: 0.5 } } });
  const a = nsp.connect("A");
  a.receive("upload", "x".repeat(2_000));
  await observer.flush();
  let reasons = batches.flatMap((b) => b.events).filter((e) => e.k === "trigger").map((e) => e.k === "trigger" && e.reason);
  assert.match(String(reasons[0]), /message too large: in "upload"/);
  await observer.stop();

  const b = setupAuto(() => undefined, { recordMs: 0, triggers: { disconnectBurst: { min: 3, ratio: 0.5 } } });
  const sockets = ["P1", "P2", "P3", "P4"].map((id) => b.nsp.connect(id));
  sockets[0].emit("disconnect", "client namespace disconnect"); // deliberate: ignored
  for (const s of sockets.slice(1)) { b.nsp.sockets.delete(s.id); s.emit("disconnect", "ping timeout"); }
  await b.observer.flush();
  reasons = b.batches.flatMap((x) => x.events).filter((e) => e.k === "trigger").map((e) => e.k === "trigger" && e.reason);
  assert.match(String(reasons[0]), /disconnection burst: 3 in 5 s \(ping timeout\)/);
  await b.observer.stop();
});

test("the collector can trigger a recording through its reply", async () => {
  let ask: string | undefined = "button";
  const { observer, batches } = setupAuto(() => { const r = ask ? { trigger: ask } : undefined; ask = undefined; return r as any; });
  await observer.flush();
  await observer.flush();
  const t = batches.flatMap((b) => b.events).find((e) => e.k === "trigger");
  assert.deepEqual(t && t.k === "trigger" && [t.source, t.reason], ["collector", "button"]);
  await observer.stop();
});

test("exported trigger() reaches every observed server", async () => {
  const { trigger } = await import("../src/index.js");
  const one = setupAuto(() => undefined);
  const two = setupAuto(() => undefined);
  trigger("from the game");
  await one.observer.flush(); await two.observer.flush();
  for (const x of [one, two]) assert.equal(x.observer.stats().triggers, 1);
  await one.observer.stop(); await two.observer.stop();
  assert.ok(process.listenerCount("uncaughtExceptionMonitor") <= 1, "a single shared listener");
});

/* ---------- Cause → effect link (step 3, block D) ---------- */

test("each send carries the id of the incoming message that triggered it, even after an await", async () => {
  const { nsp, observer, events } = setup();
  const a = nsp.connect("A");
  const b = nsp.connect("B");
  a.join("room-1"); b.join("room-1");
  let handled!: () => void;
  const done = new Promise<void>((r) => (handled = r));
  a.on("move", async () => {
    a.to("room-1").emit("state", {});          // synchronous in the handler
    await new Promise((r) => setTimeout(r, 5));
    a.send("move-ok");                          // after an await
    a.leave("room-1"); a.join("room-2");        // room changes
    handled();
  });
  a.receive("move", { x: 1 });
  nsp.to("room-1").emit("tick", {});           // game loop: no cause
  await done;
  await observer.flush();
  const got = events();
  const move = got.find((e) => e.k === "in")!;
  assert.ok(move.k === "in" && typeof move.id === "number");
  const id = move.k === "in" ? move.id : -1;
  const by = (k: string, ev?: string) => got.find((e) => e.k === k && (ev === undefined || (e as any).ev === ev || (e as any).group === ev)) as any;
  assert.equal(by("bcast", "state").cause, id);
  assert.equal(by("out", "move-ok").cause, id);
  assert.equal(by("leave", "room-1").cause, id);
  assert.equal(by("join", "room-2").cause, id);
  assert.equal(by("bcast", "tick").cause, undefined, "no cause outside a handler");
  assert.equal(by("join", "room-1").cause, undefined);
  await observer.stop();
  assert.equal((a as any).dispatch, FakeSocket.prototype.dispatch, "stop() restores the original dispatch");
});

test("cause → effect link can be disabled", async () => {
  const { nsp, observer, events } = setup({ cause: false });
  const a = nsp.connect("A");
  a.on("ping-me", () => a.send("pong-me"));
  a.receive("ping-me");
  await new Promise((r) => setImmediate(r));
  await observer.flush();
  assert.ok(events().every((e) => !("id" in e) && !("cause" in e)));
  await observer.stop();
});

/* ---------- Generic format v1 (step 3, block E) ---------- */

test("format v1: source in the batch, group names anonymized by default", async () => {
  const io = new FakeServer();
  const batches: Batch[] = [];
  const observer = observe(io, { mode: "detail", flushIntervalMs: 60_000, transport: (b) => { batches.push(b); } });
  const nsp = io.of("/");
  const a = nsp.connect("A"); const b = nsp.connect("B");
  a.join("partie-privee"); b.join("partie-privee");
  a.to("partie-privee").emit("state", {});
  nsp.adapter.broadcast({ data: ["direct"] }, { rooms: new Set(["B"]) });   // io.to(socketId): one client
  await observer.flush();
  const batch = batches[0];
  assert.equal(batch.v, 1);
  assert.equal(batch.agent.lib, "socket.io");
  const json = JSON.stringify(batch);
  assert.ok(!json.includes("partie-privee"), "no room name in clear");
  const joins = batch.events.filter((e) => e.k === "join").map((e) => e.k === "join" && e.group);
  assert.match(String(joins[0]), /^g-[0-9a-f]{12}$/);
  assert.equal(joins[0], joins[1], "same fingerprint for the same group");
  const [state, direct] = batch.events.filter((e) => e.k === "bcast") as Extract<ObsEvent, { k: "bcast" }>[];
  assert.deepEqual(state.groups, [joins[0]]);
  assert.deepEqual(state.except, ["A"], "a client id is not anonymized");
  assert.deepEqual(direct.groups, ["B"]);
  assert.deepEqual(batch.snapshot!.namespaces["/"].sockets.map((s) => s.groups), [[joins[0]], [joins[0]]]);
  await observer.stop();
});

test("trigger right after a recording ends: nothing is lost", async () => {
  const { nsp, observer, batches } = setupAuto(() => undefined, { recordMs: 30, countersIntervalMs: 60_000 });
  const a = nsp.connect("A");
  observer.trigger("first");
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 40));   // end of the recording
  await observer.flush();                         // back to idle (idle batch: not due)
  a.receive("pendant");                           // idle: kept in the buffer
  observer.trigger("second");
  await new Promise((r) => setImmediate(r));
  await observer.flush();
  const kinds = batches.flatMap((b) => b.events).map((e) => (e.k === "trigger" ? `trigger:${e.reason}` : e.k));
  assert.deepEqual(kinds, ["connect", "trigger:first", "in", "trigger:second"]);
  await observer.stop();
});
