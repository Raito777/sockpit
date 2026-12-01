/**
 * Tests of the zero-code attach (src/register.ts).
 * Starts real Node processes with --import, on a fake socket.io package with the same
 * structure as the real one (CommonJS + ESM wrapper, of("/") in the constructor, io.adapter()
 * that replaces the adapters). The benchmark then checks with the real Socket.IO.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { makeGame, runGame } from "./helpers.js";

// The "game": not a single line for the visualizer. It replaces the adapter after creation,
// fills socket.data.name in its connection handler, then broadcasts to a room.
const GAME_BODY = String.raw`
class CustomAdapter extends Adapter {}
const io = new Server();
io.adapter(CustomAdapter);
io.on("connection", (socket) => { socket.data.name = "Alice"; });
setTimeout(() => {
  const nsp = io.of("/");
  const out = [];
  const socket = {
    id: "A", rooms: new Set(["A", "room-1"]), data: {},
    onAny() {}, onAnyOutgoing(fn) { out.push(fn); }, on() {},
    notifyOutgoingListeners(p) { for (const f of out) f(...p.data); },
  };
  nsp.sockets.set("A", socket);
  nsp.adapter.addAll("A", ["A", "room-1"]);
  nsp.emit("connection", socket);
  nsp.adapter.broadcast({ data: ["state", { x: 1 }] }, { rooms: new Set(["room-1"]), except: new Set() });
  console.log("of patched:", String(Server.prototype.of).includes("observedServers"));
  setTimeout(() => process.exit(0), 400);
}, 20);
`;

const dir = makeGame(GAME_BODY);

for (const file of ["game.mjs", "game.cjs"]) {
  test(`zero-code attach, game using ${file.endsWith(".mjs") ? "import" : "require"}`, async () => {
    const { code, stdout, stderr, events } = await runGame(dir, file, { SOCKPIT_LABEL: "data.name", SOCKPIT_MODE: "detail", SOCKPIT_GROUP_NAMES: "clear" });
    assert.equal(code, 0, stderr);
    assert.match(stdout, /\[sockpit\] observation active/);
    const connect = events.find((e) => e.k === "connect");
    assert.equal(connect?.k === "connect" && connect.label, "Alice", "name read via SOCKPIT_LABEL");
    assert.ok(events.some((e) => e.k === "join" && e.group === "room-1"));
    const bcast = events.find((e) => e.k === "bcast");
    assert.ok(bcast && bcast.k === "bcast", "broadcast seen even though io.adapter() was called after attaching");
    assert.deepEqual([bcast.ev, bcast.groups, bcast.n], ["state", ["room-1"], 1]);
    assert.equal(events.filter((e) => e.k === "out").length, 0, "no double counting during the broadcast");
  });
}

test("without SOCKPIT_URL, the file does nothing", async () => {
  const { code, stdout, events } = await runGame(dir, "game.mjs", { SOCKPIT_URL: "" });
  assert.equal(code, 0);
  assert.doesNotMatch(stdout, /observation active/);
  assert.match(stdout, /of patched: false/);
  assert.equal(events.length, 0);
});
