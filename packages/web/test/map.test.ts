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

describe("carte", () => {
  test("serveur au centre, une grappe par groupe, chaque client placé dans le cadre", () => {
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

  test("trafic agrégé sur la dernière seconde", () => {
    const rec = recorded();
    const t = rec.events.at(-1)!.t;
    const tr = traffic(rec.events, t, 1_000);
    const inWindow = rec.events.filter((e) => e.t > t - 1_000 && e.t <= t);
    expect([...tr.up.values()].reduce((a, b) => a + b, 0)).toBe(inWindow.filter((e) => e.k === "in").length);
    expect(tr.toGroup.size).toBeGreaterThan(0);
  });

  test("1 000 joueurs, 100 groupes : mise en place et agrégation en quelques millisecondes", () => {
    const rec = recorded(LARGE, 5);
    const t = rec.events.at(-1)!.t;
    const started = performance.now();
    const runs = 20;
    for (let i = 0; i < runs; i++) {
      layout(rec.groups(), []);
      traffic(rec.events, t, 1_000);
    }
    const ms = (performance.now() - started) / runs;
    console.log(`carte 1 000 joueurs : ${ms.toFixed(2)} ms par image (hors dessin)`);
    expect(ms).toBeLessThan(20);
  });
});

describe("carte : message sélectionné", () => {
  test("une diffusion d'un joueur : joueur → serveur → grappe du groupe visé", async () => {
    const { highlight } = await import("../src/data/map.js");
    const L = layout(new Map([["g1", ["A", "B"]], ["g2", ["C"]]]), []);
    const h = highlight({ k: "bcast", t: 1, ns: "/", from: "A", groups: ["g2"], except: ["A"], ev: "state", bytes: 1, n: 1 }, L);
    expect(h.segments).toEqual([[L.clients.get("A"), L.server], [L.server, L.groups.get("g2")]]);
    expect(h.rings).toEqual([L.groups.get("g2")]);
    const all = highlight({ k: "bcast", t: 1, ns: "/", from: "server", groups: [], except: [], ev: "tick", bytes: 1, n: 3 }, L);
    expect(all.rings.length).toBe(2);
  });
});

describe("carte : groupes partagés", () => {
  test("joueur 1 dans A et B, joueur 2 dans A et C : tous deux reliés à la grappe A", async () => {
    const { layout } = await import("../src/data/map.js");
    const groups = new Map([
      ["A", ["j1", "j2", "a1", "a2"]],
      ["B", ["j1", "b1", "b2"]],
      ["C", ["j2", "c1", "c2"]],
    ]);
    const L = layout(groups, []);
    const linked = (sid: string, g: string) => L.links.some((l) => l.sid === sid && l.group === g);
    // Chacun est dessiné dans une grappe ou entre elles, et relié à celles où il n'est pas dessiné.
    for (const [sid, gs] of [["j1", ["A", "B"]], ["j2", ["A", "C"]]] as const) {
      expect(L.multi.get(sid)).toEqual(gs);
      const inside = gs.filter((g) => { const c = L.groups.get(g)!; const p = L.clients.get(sid)!; return Math.hypot(p.x - c.x, p.y - c.y) <= c.r; });
      for (const g of gs) if (!inside.includes(g)) expect(linked(sid, g), `${sid} → ${g}`).toBe(true);
    }
    // A, qui partage des membres avec B et avec C, est placé entre les deux.
    const order = [...L.groups.keys()];
    expect(order.indexOf("A")).not.toBe(-1);
    expect(L.members.get("A")).toContain("j2");
  });

  test("un salon général ne déplace personne : chacun reste dans sa petite grappe, relié au salon", async () => {
    const { layout } = await import("../src/data/map.js");
    const all = Array.from({ length: 40 }, (_, i) => `p${i}`);
    const groups = new Map<string, string[]>([["salon", all]]);
    for (let g = 0; g < 4; g++) groups.set(`partie-${g}`, all.filter((_, i) => i % 4 === g));
    const L = layout(groups, []);
    for (const sid of all) {
      const c = L.groups.get(`partie-${Number(sid.slice(1)) % 4}`)!;
      const p = L.clients.get(sid)!;
      expect(Math.hypot(p.x - c.x, p.y - c.y)).toBeLessThanOrEqual(c.r);
    }
    expect(L.links.filter((l) => l.group === "salon").length).toBe(40);
    expect(L.bridges.size).toBe(0);
  });

  test("groupes qui partagent des membres rangés côte à côte", async () => {
    const { orderGroups } = await import("../src/data/map.js");
    const multi = new Map([["x", ["a", "d"]], ["y", ["d", "b"]], ["z", ["b", "e"]]]);
    const order = orderGroups(["a", "b", "c", "d", "e"], multi);
    const near = (g: string, h: string) => Math.abs(order.indexOf(g) - order.indexOf(h)) === 1;
    expect(near("a", "d") && near("d", "b") && near("b", "e")).toBe(true);
  });
});

describe("carte : particules", () => {
  const L = layout(new Map([["g1", ["A", "B", "C"]], ["g2", ["D"]]]), []);

  test("un message reçu va du joueur au serveur, puis disparaît", async () => {
    const { particles } = await import("../src/data/map.js");
    const e = { k: "in" as const, t: 1_000, ns: "/", sid: "A", ev: "move", bytes: 10, id: 1 };
    const mid = particles([e], 1_225, L);
    expect(mid.streaks.in.length).toBe(4);
    const [, , x1, y1] = mid.streaks.in;
    const A = L.clients.get("A")!;
    // À mi-chemin entre le joueur et le serveur.
    expect(x1).toBeCloseTo((A.x + 0.5) / 2, 5);
    expect(y1).toBeCloseTo((A.y + 0.5) / 2, 5);
    expect(particles([e], 1_500, L).count).toBe(0);
    expect(particles([e], 900, L).count).toBe(0);
  });

  test("une diffusion : une particule par destinataire, sans l'émetteur exclu ; par grappe au-delà du budget", async () => {
    const { particles } = await import("../src/data/map.js");
    const e = { k: "bcast" as const, t: 1_000, ns: "/", from: "A", groups: ["g1"], except: ["A"], ev: "state", bytes: 1, n: 2 };
    // Après le quart du trajet (émetteur → serveur), vers B et C.
    const p = particles([e], 1_000 + 0.6 * 750, L);
    expect(p.streaks.bcast.length / 4).toBe(2);
    const grouped = particles([e], 1_000 + 0.6 * 750, L, { budget: 1 });
    expect(grouped.grouped).toBe(true);
    expect(grouped.streaks.bcast.length / 4).toBe(1);
    expect(grouped.heavy.bcast).toEqual([2]);
  });

  test("1 000 joueurs, 100 groupes : particules d'une image en quelques millisecondes", async () => {
    const { particles } = await import("../src/data/map.js");
    const rec = recorded(LARGE, 5);
    const T = rec.events.at(-1)!.t - 200;
    const L2 = layout(rec.groups(), []);
    const runs = 30;
    const started = performance.now();
    let n = 0;
    for (let i = 0; i < runs; i++) n = particles(rec.events, T + i * 16, L2).count;
    const ms = (performance.now() - started) / runs;
    console.log(`particules 1 000 joueurs : ${ms.toFixed(2)} ms par image, ${n} particules`);
    expect(ms).toBeLessThan(8);
    expect(n).toBeGreaterThan(100);
  });
});
