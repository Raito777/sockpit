/**
 * Coût réel du module, lu dans un profil CPU du serveur.
 * Plus fiable que la comparaison du CPU avec et sans module, faussée quand les bots
 * tournent sur la même machine.
 *
 *   npm run bench:server:profile     (Ctrl+C après ~30 s, bots lancés)
 *   npm run bench:profile            (lit le dernier profil du dossier prof/)
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

interface CpuNode { id: number; callFrame: { functionName: string; url: string }; children?: number[] }
interface CpuProfile { nodes: CpuNode[]; samples: number[]; timeDeltas: number[] }

const dir = process.argv[2] ?? "prof";
const files = readdirSync(dir).filter((f) => f.endsWith(".cpuprofile"));
if (files.length === 0) {
  console.error(`Aucun profil dans ${dir}/ : lancez d'abord npm run bench:server:profile`);
  process.exit(1);
}
const latest = files.sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs)[0];
const profile = JSON.parse(readFileSync(join(dir, latest), "utf8")) as CpuProfile;

const byId = new Map(profile.nodes.map((n) => [n.id, n]));
const parent = new Map<number, number>();
for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);

const isModule = (n: CpuNode) => /[\\/]src[\\/]agent[\\/]|[\\/]dist[\\/]agent[\\/]/.test(n.callFrame.url);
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
      // Sous l'enveloppe de broadcast, le travail de Socket.IO n'est pas celui du module.
      if (!sawAdapter) moduleOwn += dt;
      return;
    }
  }
  if (sawHttp) httpSend += dt;
});

const pct = (x: number) => `${((x / total) * 100).toFixed(2)} % d'un cœur`;
console.log(`profil : ${latest} (${(total / 1e6).toFixed(0)} s)`);
console.log(`serveur occupé           : ${pct(total - idle)}`);
console.log(`travail propre du module : ${pct(moduleOwn)}`);
console.log(`envoi HTTP au collecteur : ${pct(httpSend)}`);
console.log(`coût total du module     : ${pct(moduleOwn + httpSend)}`);
