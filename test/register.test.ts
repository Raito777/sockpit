/**
 * Tests du branchement sans code (src/register.ts).
 * Lance de vrais processus Node avec --import, sur un faux paquet socket.io qui a la même
 * structure que le vrai (CommonJS + wrapper ESM, of("/") dans le constructeur, io.adapter()
 * qui remplace les adaptateurs). Le banc d'essai vérifie ensuite avec le vrai Socket.IO.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Batch } from "../src/agent/index.js";

const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const registerPath = fileURLToPath(new URL(`../src/register${ext}`, import.meta.url));
// Sous tsx, les options de chargement de TypeScript sont transmises aux processus enfants.
const loaderArgs = process.execArgv.filter((a) => !a.startsWith("--test"));

const FAKE_SOCKET_IO = String.raw`
const { EventEmitter } = require("node:events");
class Adapter extends EventEmitter {
  constructor(nsp) { super(); this.nsp = nsp; this.rooms = new Map(); this.sids = new Map(); }
  addAll(id, rooms) {
    for (const r of rooms) {
      if (!this.rooms.has(r)) this.rooms.set(r, new Set());
      this.rooms.get(r).add(id);
      if (!this.sids.has(id)) this.sids.set(id, new Set());
      this.sids.get(id).add(r);
      this.emit("join-room", r, id);
    }
  }
  broadcast(packet, opts) {
    for (const id of this.rooms.get([...opts.rooms][0]) ?? []) this.nsp.sockets.get(id)?.notifyOutgoingListeners(packet);
  }
}
class Namespace extends EventEmitter {
  constructor(server, name) { super(); this.server = server; this.name = name; this.sockets = new Map(); this._initAdapter(); }
  _initAdapter() { this.adapter = new (this.server._adapterClass)(this); }
}
class Server {
  constructor() { this._nsps = new Map(); this._adapterClass = Adapter; this.sockets = this.of("/"); }
  of(name) { let n = this._nsps.get(name); if (!n) { n = new Namespace(this, name); this._nsps.set(name, n); } return n; }
  on(ev, fn) { return this.sockets.on(ev, fn); }   // comme le vrai : délégué au namespace "/"
  adapter(cls) { this._adapterClass = cls; for (const n of this._nsps.values()) n._initAdapter(); return this; }
}
module.exports = { Server, Namespace, Adapter };
`;

// Le "jeu" : aucune ligne pour le visualiseur. Il remplace l'adaptateur après la création,
// remplit socket.data.name dans son gestionnaire de connexion, puis diffuse vers une room.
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

function makeGame() {
  const dir = mkdtempSync(join(tmpdir(), "visualiseur-register-"));
  const pkg = join(dir, "node_modules", "socket.io");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({
    name: "socket.io", version: "4.8.4-fake",
    exports: { ".": { import: "./wrapper.mjs", require: "./index.js" } },
  }));
  writeFileSync(join(pkg, "index.js"), FAKE_SOCKET_IO);
  writeFileSync(join(pkg, "wrapper.mjs"), 'import io from "./index.js";\nexport const { Server, Namespace, Adapter } = io;\n');
  writeFileSync(join(dir, "game.mjs"), `import { Server, Adapter } from "socket.io";\n${GAME_BODY}`);
  writeFileSync(join(dir, "game.cjs"), `const { Server, Adapter } = require("socket.io");\n${GAME_BODY}`);
  return dir;
}

async function runGame(file: string, env: Record<string, string>) {
  const received: Batch[] = [];
  const collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => collector.listen(0, "127.0.0.1", () => r()));
  const port = (collector.address() as { port: number }).port;
  const dir = makeGame();

  const child = spawn(process.execPath, [...loaderArgs, "--import", registerPath, file], {
    cwd: dir,
    env: { ...process.env, VISUALIZER_URL: `http://127.0.0.1:${port}/ingest`, ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const code = await new Promise<number | null>((r) => child.on("exit", r));
  await new Promise<void>((r) => collector.close(() => r()));
  return { code, stdout, stderr, events: received.flatMap((b) => b.events) };
}

for (const file of ["game.mjs", "game.cjs"]) {
  test(`branchement sans code, jeu en ${file.endsWith(".mjs") ? "import" : "require"}`, async () => {
    const { code, stdout, stderr, events } = await runGame(file, { VISUALIZER_LABEL: "data.name", VISUALIZER_MODE: "detail" });
    assert.equal(code, 0, stderr);
    assert.match(stdout, /\[visualiseur\] observation active/);
    const connect = events.find((e) => e.k === "connect");
    assert.equal(connect?.k === "connect" && connect.label, "Alice", "nom lu via VISUALIZER_LABEL");
    assert.ok(events.some((e) => e.k === "join" && e.room === "room-1"));
    const bcast = events.find((e) => e.k === "bcast");
    assert.ok(bcast && bcast.k === "bcast", "diffusion vue malgré io.adapter() appelé après le branchement");
    assert.deepEqual([bcast.ev, bcast.rooms, bcast.n], ["state", ["room-1"], 1]);
    assert.equal(events.filter((e) => e.k === "out").length, 0, "pas de double comptage pendant la diffusion");
  });
}

test("sans VISUALIZER_URL, le fichier ne fait rien", async () => {
  const { code, stdout, events } = await runGame("game.mjs", { VISUALIZER_URL: "" });
  assert.equal(code, 0);
  assert.doesNotMatch(stdout, /observation active/);
  assert.match(stdout, /of patched: false/);
  assert.equal(events.length, 0);
});
