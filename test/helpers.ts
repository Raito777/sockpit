/**
 * Outils des tests qui lancent de vrais processus Node : un faux paquet socket.io qui a la même
 * structure que le vrai (CommonJS + wrapper ESM, of("/") dans le constructeur, io.adapter()
 * qui remplace les adaptateurs), un « jeu » écrit dans un dossier temporaire, et un collecteur HTTP.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Batch } from "../src/agent/index.js";

const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
export const registerPath = fileURLToPath(new URL(`../src/register${ext}`, import.meta.url));
// Sous tsx, les options de chargement de TypeScript sont transmises aux processus enfants.
const loaderArgs = process.execArgv.filter((a) => !a.startsWith("--test"));

export const FAKE_SOCKET_IO = String.raw`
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

export function makeGame(gameBody: string) {
  const dir = mkdtempSync(join(tmpdir(), "visualiseur-register-"));
  const pkg = join(dir, "node_modules", "socket.io");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({
    name: "socket.io", version: "4.8.4-fake",
    exports: { ".": { import: "./wrapper.mjs", require: "./index.js" } },
  }));
  writeFileSync(join(pkg, "index.js"), FAKE_SOCKET_IO);
  writeFileSync(join(pkg, "wrapper.mjs"), 'import io from "./index.js";\nexport const { Server, Namespace, Adapter } = io;\n');
  writeFileSync(join(dir, "game.mjs"), `import { Server, Adapter } from "socket.io";\n${gameBody}`);
  writeFileSync(join(dir, "game.cjs"), `const { Server, Adapter } = require("socket.io");\n${gameBody}`);
  return dir;
}

export async function runGame(
  dir: string,
  file: string,
  env: Record<string, string>,
  reply: () => string | undefined = () => undefined,
) {
  const received: Batch[] = [];
  const collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString()));
      const r = reply();
      if (r) res.writeHead(200, { "content-type": "application/json" }).end(r);
      else res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => collector.listen(0, "127.0.0.1", () => r()));
  const port = (collector.address() as { port: number }).port;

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
  return { code, stdout, stderr, batches: received, events: received.flatMap((b) => b.events) };
}

