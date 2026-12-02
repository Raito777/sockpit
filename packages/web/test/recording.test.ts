import { describe, expect, test } from "vitest";
import type { Batch, ObsEvent } from "@sockpit/protocol";
import { Recording, indexAt } from "../src/data/recording.js";
import { FakeGame, SMALL } from "../src/data/generator.js";

const agent = { id: "a", host: "h", pid: 1, lib: "socket.io" };
const batch = (seq: number, events: ObsEvent[], extra: Partial<Batch> = {}): Batch => ({ v: 1, agent, seq, t: 0, mode: "detail", dropped: 0, events, ...extra });

describe("recording", () => {
  test("volume per second, deliveries, continuous timeline, current second left out", () => {
    const r = new Recording();
    r.ingest(batch(0, [
      { k: "in", t: 1_000, ns: "/", sid: "A", ev: "move", bytes: 10, id: 1 },
      { k: "bcast", t: 1_001, ns: "/", from: "A", groups: ["g"], except: ["A"], ev: "state", bytes: 10, n: 9, cause: 1 },
      { k: "out", t: 3_500, ns: "/", sid: "A", ev: "pong", bytes: 5 },
      // current second: not in the timeline yet
      { k: "in", t: 4_200, ns: "/", sid: "A", ev: "move", bytes: 10 },
    ]));
    const [x, inn, out, bcast, deliveries] = r.series();
    expect(x).toEqual([1, 2, 3]);
    expect(inn).toEqual([1, 0, 0]);
    expect(out).toEqual([0, 0, 1]);
    expect(bcast).toEqual([1, 0, 0]);
    expect(deliveries).toEqual([9, 0, 1]);
  });

  test("trigger marks: per second, grouped repeats counted", () => {
    const r = new Recording();
    r.ingest(batch(0, [
      { k: "trigger", t: 2_100, source: "error", reason: "TypeError: x" },
      { k: "trigger", t: 2_900, source: "error", reason: "TypeError: x", count: 41 },
      { k: "trigger", t: 5_000, source: "anomaly", reason: "disconnection burst: 30 in 5 s" },
    ]));
    expect(r.triggerMarks()).toEqual([{ s: 2, n: 42 }, { s: 5, n: 1 }]);
  });

  test("cause and effects", () => {
    const r = new Recording();
    const inbound: ObsEvent = { k: "in", t: 1, ns: "/", sid: "A", ev: "switch", bytes: 1, id: 7 };
    const join: ObsEvent = { k: "join", t: 2, ns: "/", sid: "A", group: "g", cause: 7 };
    const out: ObsEvent = { k: "out", t: 2, ns: "/", sid: "A", ev: "switched", bytes: 1, cause: 7 };
    const tick: ObsEvent = { k: "bcast", t: 3, ns: "/", from: "server", groups: ["g"], except: [], ev: "tick", bytes: 1, n: 1 };
    r.ingest(batch(0, [inbound, join, out, tick]));
    expect(r.cause(out)).toBe(inbound);
    expect(r.cause(tick)).toBeUndefined();
    expect(r.effects(inbound)).toEqual([join, out]);
  });

  test("client state: snapshot then connections, groups, departures; sequence gaps", () => {
    const r = new Recording();
    r.ingest(batch(0, [], { snapshot: { t: 0, namespaces: { "/": { sockets: [{ sid: "A", groups: ["g1"] }] } } } }));
    r.ingest(batch(1, [
      { k: "connect", t: 1, ns: "/", sid: "B", label: "Bob" },
      { k: "join", t: 1, ns: "/", sid: "B", group: "g1" },
      { k: "leave", t: 2, ns: "/", sid: "A", group: "g1" },
    ]));
    expect([...r.groups().get("g1")!]).toEqual(["B"]);
    r.ingest(batch(3, [{ k: "disconnect", t: 3, ns: "/", sid: "B", reason: "transport close" }]));
    expect(r.clients.has("B")).toBe(false);
    expect(r.gaps).toBe(1);
  });

  test("last seconds of a trigger, older: put back in order", () => {
    const r = new Recording();
    r.ingest(batch(0, [{ k: "out", t: 5_000, ns: "/", sid: "A", bytes: 1 }]));
    r.ingest(batch(1, [{ k: "in", t: 1_000, ns: "/", sid: "A", bytes: 1 }, { k: "trigger", t: 5_100, source: "error", reason: "Error: x" }]));
    expect(r.events.map((e) => e.t)).toEqual([1_000, 5_000, 5_100]);
  });

  test("bounded size: the oldest go first", () => {
    const r = new Recording(1_000);
    const game = new FakeGame(SMALL);
    for (let t = 100; t <= 60_000; t += 100) r.ingest(game.next(t));
    expect(r.events.length).toBeLessThanOrEqual(1_000);
    expect(r.evicted).toBeGreaterThan(0);
    expect(r.series()[0][0]).toBeGreaterThanOrEqual(Math.floor(r.events[0].t / 1000));
  });

  test("indexAt: first index at the given time", () => {
    const list = [{ t: 1 }, { t: 2 }, { t: 2 }, { t: 5 }];
    expect(indexAt(list, 0)).toBe(0);
    expect(indexAt(list, 2)).toBe(1);
    expect(indexAt(list, 3)).toBe(3);
    expect(indexAt(list, 9)).toBe(4);
  });
});

describe("group state at a given time (replayed map)", () => {
  const agent = { id: "a", host: "h", pid: 1, lib: "socket.io" };
  let seq = 0;
  const batch = (t: number, events: ObsEvent[], extra: Partial<Batch> = {}): Batch => ({ v: 1, agent, seq: seq++, t, mode: "detail", dropped: 0, events, ...extra });

  test("joins, leaves, departures: the state follows the requested time, not the end", () => {
    seq = 0;
    const rec = new Recording();
    rec.ingest(batch(100, [], { snapshot: { t: 100, namespaces: { "/": { sockets: [{ sid: "A", groups: ["g1"] }] } } } }));
    rec.ingest(batch(1_000, [{ k: "connect", t: 900, ns: "/", sid: "B" }, { k: "join", t: 950, ns: "/", sid: "B", group: "g1" }]));
    rec.ingest(batch(7_000, [{ k: "join", t: 6_000, ns: "/", sid: "A", group: "g2" }]));
    rec.ingest(batch(13_000, [{ k: "leave", t: 12_000, ns: "/", sid: "A", group: "g1" }, { k: "disconnect", t: 12_500, ns: "/", sid: "B", reason: "x" }]));
    const groupsOf = (t: number) => Object.fromEntries([...rec.stateAt(t).clients].map(([sid, c]) => [sid, [...c.groups].sort()]));
    expect(groupsOf(500)).toEqual({ A: ["g1"] });
    expect(groupsOf(960)).toEqual({ A: ["g1"], B: ["g1"] });
    expect(groupsOf(6_500)).toEqual({ A: ["g1", "g2"], B: ["g1"] });
    expect(groupsOf(12_200)).toEqual({ A: ["g2"], B: ["g1"] });
    expect(groupsOf(20_000)).toEqual({ A: ["g2"] });
    // Going back after going to the end.
    expect(groupsOf(960)).toEqual({ A: ["g1"], B: ["g1"] });
    // Same state, same key (the map doesn't redo its layout).
    expect(rec.stateAt(7_000).key).toBe(rec.stateAt(8_000).key);
    expect(rec.stateAt(7_000).key).not.toBe(rec.stateAt(12_100).key);
  });

  test("events arriving late: put in their place", () => {
    seq = 0;
    const rec = new Recording();
    rec.ingest(batch(100, [{ k: "connect", t: 50, ns: "/", sid: "A" }]));
    rec.ingest(batch(20_000, [{ k: "join", t: 19_000, ns: "/", sid: "A", group: "g1" }]));
    rec.ingest(batch(20_100, [{ k: "join", t: 3_000, ns: "/", sid: "A", group: "g0" }]));
    expect([...rec.stateAt(5_000).clients.get("A")!.groups]).toEqual(["g0"]);
    expect([...rec.stateAt(19_500).clients.get("A")!.groups].sort()).toEqual(["g0", "g1"]);
  });

  test("60 s fake game: the state at each time matches the game's at that moment", () => {
    const game = new FakeGame(SMALL);
    const rec = new Recording();
    const states: [number, string][] = [];
    for (let t = 100; t <= 60_000; t += 100) {
      rec.ingest(game.next(t));
      if (t % 7_000 === 0) states.push([t, JSON.stringify(game.state().map((p) => p.sid).sort())]);
    }
    for (const [t, sids] of states) expect(JSON.stringify([...rec.stateAt(t).clients.keys()].sort()), `t=${t}`).toBe(sids);
  });
});

describe("state before the first snapshot (session started between two snapshots)", () => {
  const agent = { id: "a", host: "h", pid: 1, lib: "socket.io" };
  let seq = 0;
  const batch = (t: number, events: ObsEvent[], extra: Partial<Batch> = {}): Batch => ({ v: 1, agent, seq: seq++, t, mode: "detail", dropped: 0, events, ...extra });

  test("rebuilt backwards from the snapshot: joins, leaves, departures undone", () => {
    const rec = new Recording();
    // No snapshot at the start: only changes.
    rec.ingest(batch(1_000, [{ k: "join", t: 500, ns: "/", sid: "A", group: "g2" }]));
    rec.ingest(batch(2_000, [{ k: "leave", t: 1_500, ns: "/", sid: "B", group: "g1" }, { k: "disconnect", t: 1_500, ns: "/", sid: "B", reason: "x" }]));
    rec.ingest(batch(3_000, [], { snapshot: { t: 3_000, namespaces: { "/": { sockets: [{ sid: "A", groups: ["g1", "g2"] }, { sid: "C", groups: ["g3"] }] } } } }));
    const at = (t: number) => Object.fromEntries([...rec.stateAt(t).clients].map(([sid, c]) => [sid, [...c.groups].sort()]));
    expect(at(3_500)).toEqual({ A: ["g1", "g2"], C: ["g3"] });
    expect(at(1_700)).toEqual({ A: ["g1", "g2"], C: ["g3"] });
    expect(at(1_000)).toEqual({ A: ["g1", "g2"], B: ["g1"], C: ["g3"] });
    expect(at(100)).toEqual({ A: ["g1"], B: ["g1"], C: ["g3"] });
  });
});
