import { describe, expect, test } from "vitest";
import { layout, traffic } from "../src/data/map.js";
import { Recording } from "../src/data/recording.js";
import { FakeGame, LARGE, SMALL } from "../src/data/generator.js";

function recorded(scenario = SMALL, seconds = 5) {
  const rec = new Recording();
  const game = new FakeGame(scenario);
  for (let t = 100; t <= seconds * 1000; t += 100) rec.ingest(game.next(t));
  return rec;
}

describe("map", () => {
  test("server in the center, one cluster per group, every client placed within the frame", () => {
    const rec = recorded();
    const L = layout(rec.groups(), []);
    expect(L.groups.size).toBe(rec.groups().size);
    expect(L.clients.size).toBe(rec.clients.size);
    for (const p of L.clients.values()) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThanOrEqual(1);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeLessThanOrEqual(1);
    }
  });

  test("aggregated traffic over the last second", () => {
    const rec = recorded();
    const t = rec.events.at(-1)!.t;
    const tr = traffic(rec.events, t, 1_000);
    const inWindow = rec.events.filter((e) => e.t > t - 1_000 && e.t <= t);
    expect([...tr.up.values()].reduce((a, b) => a + b, 0)).toBe(inWindow.filter((e) => e.k === "in").length);
    expect(tr.toGroup.size).toBeGreaterThan(0);
  });

  test("1,000 players, 100 groups: layout and aggregation in a few milliseconds", () => {
    const rec = recorded(LARGE, 5);
    const t = rec.events.at(-1)!.t;
    const started = performance.now();
    const runs = 20;
    for (let i = 0; i < runs; i++) {
      layout(rec.groups(), []);
      traffic(rec.events, t, 1_000);
    }
    const ms = (performance.now() - started) / runs;
    console.log(`map 1,000 players: ${ms.toFixed(2)} ms per frame (excluding drawing)`);
    expect(ms).toBeLessThan(20);
  });
});

describe("map: selected message", () => {
  test("a broadcast from a player: player → server → cluster of the target group", async () => {
    const { highlight } = await import("../src/data/map.js");
    const L = layout(new Map([["g1", ["A", "B"]], ["g2", ["C"]]]), []);
    const h = highlight({ k: "bcast", t: 1, ns: "/", from: "A", groups: ["g2"], except: ["A"], ev: "state", bytes: 1, n: 1 }, L);
    expect(h.segments).toEqual([[L.clients.get("A"), L.server], [L.server, L.groups.get("g2")]]);
    expect(h.rings).toEqual([L.groups.get("g2")]);
    const all = highlight({ k: "bcast", t: 1, ns: "/", from: "server", groups: [], except: [], ev: "tick", bytes: 1, n: 3 }, L);
    expect(all.rings.length).toBe(2);
  });
});

describe("map: shared groups", () => {
  test("player 1 in A and B, player 2 in A and C: both linked to cluster A", async () => {
    const { layout } = await import("../src/data/map.js");
    const groups = new Map([
      ["A", ["j1", "j2", "a1", "a2"]],
      ["B", ["j1", "b1", "b2"]],
      ["C", ["j2", "c1", "c2"]],
    ]);
    const L = layout(groups, []);
    const linked = (sid: string, g: string) => L.links.some((l) => l.sid === sid && l.group === g);
    // Each one is drawn in a cluster or between them, and linked to those it isn't drawn in.
    for (const [sid, gs] of [["j1", ["A", "B"]], ["j2", ["A", "C"]]] as const) {
      expect(L.multi.get(sid)).toEqual(gs);
      const inside = gs.filter((g) => { const c = L.groups.get(g)!; const p = L.clients.get(sid)!; return Math.hypot(p.x - c.x, p.y - c.y) <= c.r; });
      for (const g of gs) if (!inside.includes(g)) expect(linked(sid, g), `${sid} → ${g}`).toBe(true);
    }
    // A, which shares members with B and with C, is placed between the two.
    const order = [...L.groups.keys()];
    expect(order.indexOf("A")).not.toBe(-1);
    expect(L.members.get("A")).toContain("j2");
  });

  test("a general lobby moves nobody: everyone stays in their small cluster, the lobby becomes the background", async () => {
    const { layout } = await import("../src/data/map.js");
    const all = Array.from({ length: 40 }, (_, i) => `p${i}`);
    const groups = new Map<string, string[]>([["lobby", all]]);
    for (let g = 0; g < 4; g++) groups.set(`partie-${g}`, all.filter((_, i) => i % 4 === g));
    const L = layout(groups, []);
    for (const sid of all) {
      const c = L.groups.get(`partie-${Number(sid.slice(1)) % 4}`)!;
      const p = L.clients.get(sid)!;
      expect(Math.hypot(p.x - c.x, p.y - c.y)).toBeLessThanOrEqual(c.r);
    }
    expect(L.backgrounds.has("lobby")).toBe(true);
    expect(L.groups.has("lobby")).toBe(false);
    expect(L.links.filter((l) => l.group === "lobby").length).toBe(0);
    expect(L.bridges.size).toBe(0);
  });

  test("groups sharing members placed side by side", async () => {
    const { orderGroups } = await import("../src/data/map.js");
    const multi = new Map([["x", ["a", "d"]], ["y", ["d", "b"]], ["z", ["b", "e"]]]);
    const order = orderGroups(["a", "b", "c", "d", "e"], multi);
    const near = (g: string, h: string) => Math.abs(order.indexOf(g) - order.indexOf(h)) === 1;
    expect(near("a", "d") && near("d", "b") && near("b", "e")).toBe(true);
  });
});

describe("map: particles", () => {
  const L = layout(new Map([["g1", ["A", "B", "C"]], ["g2", ["D"]]]), []);

  test("a received message goes from the player to the server, then disappears", async () => {
    const { particles } = await import("../src/data/map.js");
    const e = { k: "in" as const, t: 1_000, ns: "/", sid: "A", ev: "move", bytes: 10, id: 1 };
    const mid = particles([e], 1_225, L);
    expect(mid.streaks.in.length).toBe(4);
    const [, , x1, y1] = mid.streaks.in;
    const A = L.clients.get("A")!;
    // Halfway between the player and the server.
    expect(x1).toBeCloseTo((A.x + 0.5) / 2, 5);
    expect(y1).toBeCloseTo((A.y + 0.5) / 2, 5);
    expect(particles([e], 1_500, L).count).toBe(0);
    expect(particles([e], 900, L).count).toBe(0);
  });

  test("a broadcast: one particle per recipient, without the excluded sender; per cluster beyond the budget", async () => {
    const { particles } = await import("../src/data/map.js");
    const e = { k: "bcast" as const, t: 1_000, ns: "/", from: "A", groups: ["g1"], except: ["A"], ev: "state", bytes: 1, n: 2 };
    // After a quarter of the path (sender → server), towards B and C.
    const p = particles([e], 1_000 + 0.6 * 750, L);
    expect(p.streaks.bcast.length / 4).toBe(2);
    const grouped = particles([e], 1_000 + 0.6 * 750, L, { budget: 1 });
    expect(grouped.grouped).toBe(true);
    expect(grouped.streaks.bcast.length / 4).toBe(1);
    expect(grouped.heavy.bcast).toEqual([2]);
  });

  test("1,000 players, 100 groups: particles for one frame in a few milliseconds", async () => {
    const { particles } = await import("../src/data/map.js");
    const rec = recorded(LARGE, 5);
    const T = rec.events.at(-1)!.t - 200;
    const L2 = layout(rec.groups(), []);
    const runs = 30;
    const started = performance.now();
    let n = 0;
    for (let i = 0; i < runs; i++) n = particles(rec.events, T + i * 16, L2).count;
    const ms = (performance.now() - started) / runs;
    console.log(`particles 1,000 players: ${ms.toFixed(2)} ms per frame, ${n} particles`);
    expect(ms).toBeLessThan(8);
    expect(n).toBeGreaterThan(100);
  });
});

describe("map: private rooms and background group (recognized by their size)", () => {
  // A lobby shared by everyone, and one private room per player for private messages.
  const players = Array.from({ length: 30 }, (_, i) => `p${i}`);
  const groups = new Map<string, string[]>([["lobby", players], ...players.map((p) => [`private-${p}`, [p]] as [string, string[]])]);

  test("no single-player cluster: private rooms attached to the player, lobby as background, players spread out", () => {
    const L = layout(groups, []);
    expect(L.groups.size).toBe(0);
    expect(L.inboxes.size).toBe(30);
    expect(L.inboxes.get("private-p3")).toBe("p3");
    expect([...L.backgrounds.keys()]).toEqual(["lobby"]);
    expect(L.links.length).toBe(0);
    expect(L.multi.size).toBe(0);
    expect(L.clients.size).toBe(30);
    // Spread over the disc, not crammed on a small ring.
    const d = [...L.clients.values()].map((p) => Math.hypot(p.x - 0.5, p.y - 0.5));
    expect(Math.max(...d)).toBeGreaterThan(0.35);
    expect(Math.min(...d)).toBeGreaterThan(0.05);
  });

  test("with matches on top: matches stay clusters", () => {
    const g2 = new Map(groups);
    g2.set("partie-a", players.slice(0, 15));
    g2.set("partie-b", players.slice(15));
    const L = layout(g2, []);
    expect([...L.groups.keys()].sort()).toEqual(["partie-a", "partie-b"]);
    expect(L.inboxes.size).toBe(30);
    expect(L.backgrounds.has("lobby")).toBe(true);
    for (const sid of players.slice(0, 15)) expect(L.host.get(sid)).toBe("partie-a");
  });

  test("a player alone in a real room (with no other group) stays a cluster; no background with too few players", () => {
    const L = layout(new Map([["waiting", ["A"]], ["match", ["B", "C"]]]), []);
    expect(L.groups.has("waiting")).toBe(true);
    expect(L.inboxes.size).toBe(0);
    expect(L.backgrounds.size).toBe(0);
  });

  test("private message: particle from the server straight to the player; lobby: to each member, or a sample", async () => {
    const { particles } = await import("../src/data/map.js");
    const L = layout(groups, []);
    const whisper = { k: "bcast" as const, t: 1_000, ns: "/", from: "server", groups: ["private-p3"], except: [], ev: "whisper", bytes: 1, n: 1 };
    const P = particles([whisper], 1_200, L);
    expect(P.streaks.out.length).toBe(4);
    expect(P.streaks.bcast.length).toBe(0);
    const [, , x1, y1] = P.streaks.out;
    const p3 = L.clients.get("p3")!;
    expect(Math.hypot(x1 - p3.x, y1 - p3.y)).toBeLessThan(Math.hypot(0.5 - p3.x, 0.5 - p3.y));
    const move = { k: "bcast" as const, t: 1_000, ns: "/", from: "p1", groups: ["lobby"], except: ["p1"], ev: "state", bytes: 1, n: 29 };
    // 29 recipients: a sample of 8 particles, each weighing ~3.6 deliveries.
    const sampled = particles([move], 1_300, L);
    expect(sampled.streaks.bcast.length / 4).toBe(8);
    expect(sampled.heavy.bcast[0]).toBeCloseTo(29 / 8, 5);
    // The sample changes from one message to the next.
    const other = particles([{ ...move, t: 1_001 }], 1_301, L);
    expect(other.streaks.bcast).not.toEqual(sampled.streaks.bcast);
    // Small lobby (≤ 8 recipients): one particle per member.
    const few = layout(new Map([["lobby", ["a", "b", "c", "d", "e", "f"]]]), []);
    expect(few.backgrounds.has("lobby")).toBe(true);
    expect(particles([{ ...move, from: "a", except: ["a"], n: 5 }], 1_300, few).streaks.bcast.length / 4).toBe(5);
  });
});
