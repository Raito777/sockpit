/**
 * Mini-collecteur du banc d'essai : reçoit les lots du module, vérifie le format v1,
 * reconstruit l'état (clients, groupes) et affiche des statistiques toutes les 5 secondes.
 * Il ne connaît que les notions génériques du format (espace, client, groupe), rien de Socket.IO.
 *
 *   npm run bench:collector          (port 4700, ou PORT=…)
 *   GET http://127.0.0.1:4700/stats  → état courant en JSON
 *
 * Simule un administrateur qui regarde la page : tant qu'il est « connecté », le collecteur
 * répond `{"detail":true}` et le module envoie chaque événement ; sinon le module reste en veille
 * (compteurs seulement).
 *   ADMIN=0 npm run bench:collector  démarrer sans administrateur (défaut : ADMIN=1)
 *   POST http://127.0.0.1:4700/admin?on=1 (ou on=0) pendant la mesure
 *   POST http://127.0.0.1:4700/trigger?reason=… déclenche un enregistrement (réponse au lot suivant)
 */

import { createServer } from "node:http";
import type { Batch, Counters, ObsEvent } from "../src/agent/types.js";

const PORT = Number(process.env.PORT ?? 4700);
const REPORT_MS = 5_000;
let admin = process.env.ADMIN !== "0";
let pendingTrigger: string | undefined;
// Lien cause → effet : par type d'envoi, [total, avec cause]
const causeStats = new Map<string, [number, number]>();

const REQUIRED: Record<ObsEvent["k"], string[]> = {
  connect: ["sid"],
  disconnect: ["sid", "reason"],
  join: ["sid", "group"],
  leave: ["sid", "group"],
  in: ["sid", "bytes"],
  out: ["sid", "bytes"],
  bcast: ["from", "groups", "except", "bytes", "n"],
  trigger: ["source", "reason"],
  wire: ["sid", "packets", "waitMs"],
};

// État reconstruit : client → groupes
const players = new Map<string, Set<string>>();
// Un exemple par type et par nom d'événement (bcast:state, bcast:tick, in:move…)
const samples = new Map<string, ObsEvent>();
// Agents dont on a reçu un instantané : les autres sont invités à en envoyer un.
const synced = new Set<string>();

let win = newWindow();
const totals = { batches: 0, events: 0, dropped: 0, invalid: 0, deliveries: 0 };
const lastSeq = new Map<string, number>();
let seqGaps = 0;

function newWindow() {
  return {
    start: Date.now(),
    batches: 0,
    bytesIn: 0,
    byKind: {} as Record<string, number>,
    payloadBytes: 0,
    deliveries: 0,
    dropped: 0,
    maxLagMs: 0,
    modes: {} as Record<string, number>,
    counted: 0,
    lastCounters: undefined as Counters | undefined,
  };
}

function apply(e: ObsEvent) {
  switch (e.k) {
    case "connect":
      players.set(e.sid, players.get(e.sid) ?? new Set());
      break;
    case "disconnect":
      players.delete(e.sid);
      break;
    case "join":
      (players.get(e.sid) ?? players.set(e.sid, new Set()).get(e.sid)!).add(e.group);
      break;
    case "leave":
      players.get(e.sid)?.delete(e.group);
      break;
  }
}

function validate(e: any): boolean {
  // Champs facultatifs typés s'ils sont présents ; nom d'événement borné (il vient d'un client).
  if (e?.ev !== undefined && (typeof e.ev !== "string" || e.ev.length > 100)) return false;
  if (!e || typeof e.k !== "string" || !(e.k in REQUIRED)) return false;
  if (typeof e.t !== "number") return false;
  if (e.k !== "trigger" && typeof e.ns !== "string") return false;
  return REQUIRED[e.k as ObsEvent["k"]].every((f) => e[f] !== undefined);
}

/** Retourne true si le collecteur doit demander un instantané à l'agent. */
function ingest(batch: Batch, rawBytes: number): boolean {
  if (batch.v !== 1) throw new Error(`format ${batch.v} non pris en charge`);
  const now = Date.now();
  totals.batches++;
  win.batches++;
  win.bytesIn += rawBytes;
  win.dropped += batch.dropped;
  totals.dropped += batch.dropped;
  win.maxLagMs = Math.max(win.maxLagMs, now - batch.t);
  win.modes[batch.mode] = (win.modes[batch.mode] ?? 0) + 1;
  if (batch.counters) {
    win.lastCounters = batch.counters;
    for (const c of batch.counters.types) win.counted += c.n;
  }

  const prev = lastSeq.get(batch.agent.id);
  if (prev !== undefined && batch.seq !== prev + 1) seqGaps++;
  lastSeq.set(batch.agent.id, batch.seq);

  if (batch.snapshot) {
    synced.add(batch.agent.id);
    players.clear();
    for (const nsp of Object.values(batch.snapshot.namespaces))
      for (const s of nsp.sockets) players.set(s.sid, new Set(s.groups));
  }

  for (const e of batch.events) {
    if (!validate(e)) {
      totals.invalid++;
      continue;
    }
    totals.events++;
    win.byKind[e.k] = (win.byKind[e.k] ?? 0) + 1;
    if (e.k === "trigger") {
      const history = batch.events.filter((x) => x.t < e.t).length;
      // Le tampon arrive par morceaux de 5 000 : le déclenchement est dans le dernier.
      console.log(`[collecteur] DÉCLENCHEMENT ${e.source} : ${e.reason} (${history} événements antérieurs dans ce lot, le dernier des morceaux du tampon)`);
    }
    const key = e.k === "in" || e.k === "out" || e.k === "bcast" ? `${e.k}:${e.ev ?? "(sans nom)"}` : e.k;
    if (!samples.has(key)) samples.set(key, e);
    if (e.k === "in" || e.k === "out" || e.k === "bcast") win.payloadBytes += e.bytes;
    if (e.k === "out" || e.k === "bcast" || e.k === "join" || e.k === "leave") {
      const key = e.k === "out" || e.k === "bcast" ? `${e.k}:${e.ev ?? "(sans nom)"}` : e.k;
      const s = causeStats.get(key) ?? causeStats.set(key, [0, 0]).get(key)!;
      s[0]++;
      if (e.cause !== undefined) s[1]++;
    }
    if (e.k === "bcast") {
      win.deliveries += e.n;
      totals.deliveries += e.n;
    }
    if (e.k === "out") {
      win.deliveries += 1;
      totals.deliveries += 1;
    }
    apply(e);
  }
  return !synced.has(batch.agent.id);
}

function groupCount() {
  const groups = new Set<string>();
  for (const g of players.values()) for (const x of g) groups.add(x);
  return groups.size;
}

function report() {
  const secs = (Date.now() - win.start) / 1000;
  const rate = (n: number) => Math.round(n / secs);
  const modes = Object.entries(win.modes).map(([m, n]) => `${m}=${n}`).join(" ");
  const c = win.lastCounters;
  const watch = c
    ? ` | compteurs: joueurs=${c.players} groupes=${c.groups} types=${c.types.length} messages=${rate(win.counted)}/s` +
      (c.wire ? ` | réseau: files en attente=${c.wire.delayed} attente max=${c.wire.maxWaitMs} ms jamais écrits=${c.wire.unsent}` : "") +
      (c.load ? ` | coût module estimé=${c.load.cpu} %${c.load.shed ? ` coupé=${c.load.shed.join(",")}` : ""}` : "")
    : "";
  const kinds = Object.entries(win.byKind)
    .map(([k, n]) => `${k}=${rate(n)}/s`)
    .join("  ");
  console.log(
    `[collecteur] admin=${admin ? "oui" : "non"} lots(${modes || "aucun"})${watch}\n` +
      `[collecteur] joueurs=${players.size} groupes=${groupCount()} | ${kinds || "aucun événement"}` +
      ` | livraisons=${rate(win.deliveries)}/s | lots=${rate(win.batches)}/s` +
      ` | réseau module→collecteur=${(win.bytesIn / secs / 1024).toFixed(0)} Ko/s` +
      ` | taille messages=${(win.payloadBytes / secs / 1024).toFixed(0)} Ko/s` +
      ` | retard max=${win.maxLagMs} ms | perdus=${win.dropped} | invalides=${totals.invalid} | trous de séquence=${seqGaps}`,
  );
  win = newWindow();
}

const server = createServer((req, res) => {
  if (req.method === "POST" && req.url === "/ingest") {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      try {
        const wantSnapshot = ingest(JSON.parse(raw.toString("utf8")) as Batch, raw.length);
        const reply = {
          ...(wantSnapshot ? { snapshot: true } : {}),
          ...(admin ? { detail: true } : {}),
          ...(pendingTrigger !== undefined ? { trigger: pendingTrigger } : {}),
        };
        pendingTrigger = undefined;
        if (Object.keys(reply).length) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
        } else {
          res.writeHead(204).end();
        }
      } catch {
        res.writeHead(400).end();
      }
    });
    return;
  }
  if (req.method === "POST" && req.url?.startsWith("/admin")) {
    admin = new URL(req.url, "http://x").searchParams.get("on") !== "0";
    console.log(`[collecteur] administrateur ${admin ? "connecté : détail demandé" : "parti : veille"}`);
    res.writeHead(204).end();
    return;
  }
  if (req.method === "POST" && req.url?.startsWith("/trigger")) {
    pendingTrigger = new URL(req.url, "http://x").searchParams.get("reason") ?? "bouton";
    res.writeHead(204).end();
    return;
  }
  if (req.method === "GET" && req.url === "/stats") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        { players: players.size, groups: groupCount(), totals, seqGaps, samples: Object.fromEntries(samples) },
        null,
        2,
      ),
    );
    return;
  }
  res.writeHead(404).end();
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[collecteur] en écoute sur http://127.0.0.1:${PORT}/ingest (stats : /stats)`);
});

setInterval(report, REPORT_MS);

process.on("SIGINT", () => {
  console.log("\n[collecteur] un exemple de chaque type et nom d'événement reçu :");
  for (const [key, e] of [...samples].sort(([a], [b]) => a.localeCompare(b)))
    console.log(`   ${key.padEnd(16)} ${JSON.stringify(e)}`);
  console.log("[collecteur] lien cause → effet (part des envois qui portent la cause) :");
  for (const [key, [n, c]] of [...causeStats].sort(([a], [b]) => a.localeCompare(b)))
    console.log(`   ${key.padEnd(16)} ${((c / n) * 100).toFixed(1).padStart(5)} %  (${n})`);
  console.log("[collecteur] totaux :", JSON.stringify({ ...totals, seqGaps }));
  process.exit(0);
});
