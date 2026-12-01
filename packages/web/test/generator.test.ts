import { describe, expect, test } from "vitest";
import { Check, Errors } from "typebox/value";
import { BatchSchema, type Batch, type ObsEvent } from "@sockpit/protocol";
import { FakeGame, LARGE, SMALL, type Scenario } from "../src/data/generator.js";

function run(scenario: Scenario, seconds: number, t0 = 1_800_000_000_000) {
  const game = new FakeGame(scenario);
  const batches: Batch[] = [];
  for (let t = t0 + 100; t <= t0 + seconds * 1000; t += 100) batches.push(game.next(t));
  return { game, batches, events: batches.flatMap((b) => b.events) };
}

describe("faux jeu au format v1", () => {
  test("20 joueurs, 4 groupes : lots conformes au schéma, réalistes", () => {
    const { batches, events } = run(SMALL, 60);
    for (const b of batches) expect(Check(BatchSchema, b), JSON.stringify([...Errors(BatchSchema, b)].slice(0, 2))).toBe(true);
    const kinds = new Set(events.map((e) => e.k));
    for (const k of ["connect", "join", "in", "out", "bcast", "leave", "wire"]) expect(kinds.has(k as ObsEvent["k"]), k).toBe(true);
    const last = batches.findLast((b) => b.counters)!.counters!;
    expect(last.players).toBe(20);
    expect(last.groups).toBeLessThanOrEqual(6); // 4 groupes de jeu + 2 équipes
    // ~1 message par joueur et par seconde
    const inbound = events.filter((e) => e.k === "in").length / 60;
    expect(inbound).toBeGreaterThan(12);
    expect(inbound).toBeLessThan(30);
    expect(batches.map((b) => b.seq)).toEqual(batches.map((_, i) => i));
    expect(batches[0].snapshot).toBeDefined();
  });

  test("chaque envoi qui porte une cause renvoie à un message entrant antérieur ; la boucle de jeu n'en a pas", () => {
    const { events } = run(SMALL, 20);
    const ids = new Map<number, ObsEvent>();
    for (const e of events) {
      if (e.k === "in" && e.id !== undefined) ids.set(e.id, e);
      if ("cause" in e && e.cause !== undefined) {
        const c = ids.get(e.cause);
        expect(c, `cause ${e.cause}`).toBeDefined();
        expect(c!.t).toBeLessThanOrEqual(e.t);
      }
      if (e.k === "bcast" && e.ev === "tick") expect(e.cause).toBeUndefined();
    }
  });

  test("1 000 joueurs, 100 groupes : volume de la cible, conforme", () => {
    const { batches, events } = run(LARGE, 10);
    for (const b of batches.slice(0, 20)) expect(Check(BatchSchema, b)).toBe(true);
    const perSecond = events.length / 10;
    expect(perSecond).toBeGreaterThan(1_500);
    expect(perSecond).toBeLessThan(3_500);
    // 100 groupes de jeu + 15 équipes
    expect(batches.findLast((b) => b.counters)!.counters!.groups).toBe(115);
  });

  test("déterministe ; déclenchement au lot suivant", () => {
    const a = run(SMALL, 3).events;
    const b = run(SMALL, 3).events;
    expect(a).toEqual(b);
    const game = new FakeGame(SMALL);
    game.next(1_000);
    game.trigger("bouton");
    const batch = game.next(1_100);
    expect(batch.events.at(-1)).toMatchObject({ k: "trigger", source: "collector", reason: "bouton" });
  });

  test("groupes anonymisés comme le module (g- + 12 hexadécimaux)", () => {
    const { game } = run(SMALL, 1);
    for (const c of game.state()) expect(c.group).toMatch(/^g-[0-9a-f]{12}$/);
  });
});
