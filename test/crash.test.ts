/**
 * Enregistrement déclenché par une erreur, dans de vrais processus Node (étape 3, bloc C).
 * Le module ne doit jamais changer la façon dont le jeu s'arrête : même code de sortie,
 * même message d'erreur, avec ou sans module. Il envoie seulement les dernières secondes au mieux.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { makeGame, runGame } from "./helpers.js";

// Un joueur, une room, une diffusion, puis la fin propre au scénario (TAIL).
const game = (tail: string) => String.raw`
const io = new Server();
setTimeout(() => {
  const nsp = io.of("/");
  const socket = {
    id: "A", rooms: new Set(["A", "room-1"]), data: {},
    onAny() {}, onAnyOutgoing() {}, on() {},
    notifyOutgoingListeners() {},
  };
  nsp.sockets.set("A", socket);
  nsp.adapter.addAll("A", ["A", "room-1"]);
  nsp.emit("connection", socket);
  nsp.adapter.broadcast({ data: ["state", { x: 1 }] }, { rooms: new Set(["room-1"]), except: new Set() });
}, 20);
setTimeout(() => {
${tail}
}, 300);
`;

const scenarios = {
  throw: game(`throw new Error("boom");`),
  reject: game(`Promise.reject(new Error("rejet"));`),
  handled: game(`
process.on("uncaughtException", (err) => console.log("le jeu gère :", err.message));
setTimeout(() => process.exit(0), 400);
throw new Error("gérée");`),
  emit: game(`process.emit("sockpit:trigger", "raison du jeu"); setTimeout(() => process.exit(0), 300);`),
};

const dirs = Object.fromEntries(Object.entries(scenarios).map(([k, body]) => [k, makeGame(body)]));
const quiet = { VISUALIZER_QUIET: "1" };

/** Événements reçus avant le déclenchement, et le déclenchement lui-même. */
function triggerOf(events: { k: string }[]) {
  const i = events.findIndex((e) => e.k === "trigger");
  // Le faux jeu ajoute la room avant d'émettre la connexion : l'ordre n'est pas significatif ici.
  return { trigger: events[i] as any, before: events.slice(0, i).map((e) => e.k).sort() };
}

test("exception non captée : même arrêt que sans module, dernières secondes envoyées", async () => {
  const without = await runGame(dirs.throw, "game.mjs", { ...quiet, VISUALIZER_URL: "" });
  const withModule = await runGame(dirs.throw, "game.mjs", quiet);
  assert.equal(without.code, 1);
  assert.equal(withModule.code, without.code, "même code de sortie");
  assert.equal(withModule.stderr, without.stderr, "même message d'erreur");
  const { trigger, before } = triggerOf(withModule.events);
  assert.deepEqual([trigger?.source, trigger?.reason], ["error", "Error: boom"]);
  assert.deepEqual(before, ["bcast", "connect", "join"], "le tampon de veille précède le déclenchement");
});

test("promesse rejetée non gérée : même arrêt, source « rejection »", async () => {
  const without = await runGame(dirs.reject, "game.mjs", { ...quiet, VISUALIZER_URL: "" });
  const withModule = await runGame(dirs.reject, "game.mjs", quiet);
  assert.equal(without.code, 1);
  assert.equal(withModule.code, without.code);
  assert.equal(withModule.stderr, without.stderr);
  const { trigger, before } = triggerOf(withModule.events);
  assert.deepEqual([trigger?.source, trigger?.reason], ["rejection", "Error: rejet"]);
  assert.deepEqual(before, ["bcast", "connect", "join"]);
});

test("exception gérée par le jeu : le jeu continue, envoi normal", async () => {
  const r = await runGame(dirs.handled, "game.cjs", quiet);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /le jeu gère : gérée/);
  const { trigger } = triggerOf(r.events);
  assert.equal(trigger?.source, "error");
});

test("le jeu déclenche sans dépendance : process.emit(\"sockpit:trigger\")", async () => {
  const r = await runGame(dirs.emit, "game.mjs", quiet);
  assert.equal(r.code, 0, r.stderr);
  const { trigger, before } = triggerOf(r.events);
  assert.deepEqual([trigger?.source, trigger?.reason], ["game", "raison du jeu"]);
  assert.deepEqual(before, ["bcast", "connect", "join"]);
  const after = r.batches.filter((b) => b.events.some((e) => e.k === "trigger"));
  assert.equal(after[0].mode, "detail");
});
