/**
 * Error-triggered recording, in real Node processes (step 3, block C).
 * The module must never change how the game exits: same exit code,
 * same error message, with or without the module. It only sends the last seconds, best effort.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { makeGame, runGame } from "./helpers.js";

// One player, one room, one broadcast, then the scenario-specific ending (TAIL).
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
  reject: game(`Promise.reject(new Error("rejected"));`),
  handled: game(`
process.on("uncaughtException", (err) => console.log("the game handles:", err.message));
setTimeout(() => process.exit(0), 400);
throw new Error("handled");`),
  emit: game(`process.emit("sockpit:trigger", "game reason"); setTimeout(() => process.exit(0), 300);`),
};

const dirs = Object.fromEntries(Object.entries(scenarios).map(([k, body]) => [k, makeGame(body)]));
const quiet = { SOCKPIT_QUIET: "1" };

/** Events received before the trigger, and the trigger itself. */
function triggerOf(events: { k: string }[]) {
  const i = events.findIndex((e) => e.k === "trigger");
  // The fake game adds the room before emitting the connection: the order doesn't matter here.
  return { trigger: events[i] as any, before: events.slice(0, i).map((e) => e.k).sort() };
}

test("uncaught exception: same exit as without the module, last seconds sent", async () => {
  const without = await runGame(dirs.throw, "game.mjs", { ...quiet, SOCKPIT_URL: "" });
  const withModule = await runGame(dirs.throw, "game.mjs", quiet);
  assert.equal(without.code, 1);
  assert.equal(withModule.code, without.code, "same exit code");
  assert.equal(withModule.stderr, without.stderr, "same error message");
  const { trigger, before } = triggerOf(withModule.events);
  assert.deepEqual([trigger?.source, trigger?.reason], ["error", "Error: boom"]);
  assert.deepEqual(before, ["bcast", "connect", "join"], "the idle buffer precedes the trigger");
});

test("unhandled promise rejection: same exit, source \"rejection\"", async () => {
  const without = await runGame(dirs.reject, "game.mjs", { ...quiet, SOCKPIT_URL: "" });
  const withModule = await runGame(dirs.reject, "game.mjs", quiet);
  assert.equal(without.code, 1);
  assert.equal(withModule.code, without.code);
  assert.equal(withModule.stderr, without.stderr);
  const { trigger, before } = triggerOf(withModule.events);
  assert.deepEqual([trigger?.source, trigger?.reason], ["rejection", "Error: rejected"]);
  assert.deepEqual(before, ["bcast", "connect", "join"]);
});

test("exception handled by the game: the game keeps running, normal send", async () => {
  const r = await runGame(dirs.handled, "game.cjs", quiet);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /the game handles: handled/);
  const { trigger } = triggerOf(r.events);
  assert.equal(trigger?.source, "error");
});

test("the game triggers without a dependency: process.emit(\"sockpit:trigger\")", async () => {
  const r = await runGame(dirs.emit, "game.mjs", quiet);
  assert.equal(r.code, 0, r.stderr);
  const { trigger, before } = triggerOf(r.events);
  assert.deepEqual([trigger?.source, trigger?.reason], ["game", "game reason"]);
  assert.deepEqual(before, ["bcast", "connect", "join"]);
  const after = r.batches.filter((b) => b.events.some((e) => e.k === "trigger"));
  assert.equal(after[0].mode, "detail");
});
