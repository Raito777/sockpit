/**
 * Actual cost of the module, read from a CPU profile of the server.
 * More reliable than comparing CPU with and without the module, which is skewed when the bots
 * run on the same machine.
 *
 *   npm run bench:server:profile     (Ctrl+C after ~30 s, with bots running)
 *   npm run bench:profile            (reads the latest profile in prof/)
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

interface CpuNode { id: number; callFrame: { functionName: string; url: string }; children?: number[] }
interface CpuProfile { nodes: CpuNode[]; samples: number[]; timeDeltas: number[] }

const dir = process.argv[2] ?? "prof";
const files = readdirSync(dir).filter((f) => f.endsWith(".cpuprofile"));
if (files.length === 0) {
  console.error(`No profile in ${dir}/: run npm run bench:server:profile first`);
  process.exit(1);
}
const latest = files.sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs)[0];
const profile = JSON.parse(readFileSync(join(dir, latest), "utf8")) as CpuProfile;

const byId = new Map(profile.nodes.map((n) => [n.id, n]));
const parent = new Map<number, number>();
for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);

const isModule = (n: CpuNode) => /[\\/]agent[\\/](src|dist)[\\/]/.test(n.callFrame.url);
const isAdapter = (n: CpuNode) => n.callFrame.url.includes("socket.io-adapter");
const isHttpClient = (n: CpuNode) => /undici|_http_client|_http_agent/.test(n.callFrame.url);

let total = 0, idle = 0, moduleOwn = 0, httpSend = 0;
profile.samples.forEach((id, i) => {
  const dt = profile.timeDeltas[i];
  total += dt;
  const leaf = byId.get(id)!;
  if (leaf.callFrame.functionName === "(idle)") { idle += dt; return; }
  let sawAdapter = false, sawHttp = false;
  for (let n: CpuNode | undefined = leaf; n; n = byId.get(parent.get(n.id) ?? -1)) {
    if (isHttpClient(n)) sawHttp = true;
    if (isAdapter(n)) sawAdapter = true;
    if (isModule(n)) {
      // Under the broadcast wrapper, Socket.IO's work is not the module's.
      if (!sawAdapter) moduleOwn += dt;
      return;
    }
  }
  if (sawHttp) httpSend += dt;
});

const pct = (x: number) => `${((x / total) * 100).toFixed(2)}% of one core`;
console.log(`profile: ${latest} (${(total / 1e6).toFixed(0)} s)`);
console.log(`server busy              : ${pct(total - idle)}`);
console.log(`module's own work        : ${pct(moduleOwn)}`);
console.log(`HTTP send to collector   : ${pct(httpSend)}`);
console.log(`total module cost        : ${pct(moduleOwn + httpSend)}`);
