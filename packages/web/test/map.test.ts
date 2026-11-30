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
