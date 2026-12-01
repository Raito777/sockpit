/**
 * Benchmark mini-collector: receives batches from the module, checks format v1,
 * rebuilds the state (clients, groups) and prints statistics every 5 seconds.
 * It only knows the generic concepts of the format (space, client, group), nothing Socket.IO-specific.
 *
 *   npm run bench:collector          (port 4700, or PORT=…)
 *   GET http://127.0.0.1:4700/stats  → current state as JSON
 *
 * Simulates an admin watching the page: while they are "connected", the collector
 * replies `{"detail":true}` and the module sends every event; otherwise the module stays idle
 * (counters only).
 *   ADMIN=0 npm run bench:collector  start without an admin (default: ADMIN=1)
 *   POST http://127.0.0.1:4700/admin?on=1 (or on=0) during the measurement
 *   POST http://127.0.0.1:4700/trigger?reason=… triggers a recording (reply to the next batch)
 */

import { createServer } from "node:http";
import type { Batch, Counters, ObsEvent } from "@sockpit/protocol";

const PORT = Number(process.env.PORT ?? 4700);
const REPORT_MS = 5_000;
let admin = process.env.ADMIN !== "0";
let pendingTrigger: string | undefined;
// Cause → effect link: per send kind, [total, with cause]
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

// Rebuilt state: client → groups
const players = new Map<string, Set<string>>();
// One example per kind and event name (bcast:state, bcast:tick, in:move…)
const samples = new Map<string, ObsEvent>();
// Agents we received a snapshot from: the others are asked to send one.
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
  // Optional fields typed if present; event name bounded (it comes from a client).
  if (e?.ev !== undefined && (typeof e.ev !== "string" || e.ev.length > 100)) return false;
  if (!e || typeof e.k !== "string" || !(e.k in REQUIRED)) return false;
  if (typeof e.t !== "number") return false;
  if (e.k !== "trigger" && typeof e.ns !== "string") return false;
  return REQUIRED[e.k as ObsEvent["k"]].every((f) => e[f] !== undefined);
}

/** Returns true if the collector must ask the agent for a snapshot. */
function ingest(batch: Batch, rawBytes: number): boolean {
  if (batch.v !== 1) throw new Error(`format ${batch.v} not supported`);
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
      // The buffer arrives in chunks of 5,000: the trigger is in the last one.
      console.log(`[collector] TRIGGER ${e.source}: ${e.reason} (${history} earlier events in this batch, the last of the buffer chunks)`);
    }
    const key = e.k === "in" || e.k === "out" || e.k === "bcast" ? `${e.k}:${e.ev ?? "(unnamed)"}` : e.k;
    if (!samples.has(key)) samples.set(key, e);
    if (e.k === "in" || e.k === "out" || e.k === "bcast") win.payloadBytes += e.bytes;
    if (e.k === "out" || e.k === "bcast" || e.k === "join" || e.k === "leave") {
      const key = e.k === "out" || e.k === "bcast" ? `${e.k}:${e.ev ?? "(unnamed)"}` : e.k;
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
    ? ` | counters: players=${c.players} groups=${c.groups} types=${c.types.length} messages=${rate(win.counted)}/s` +
      (c.wire ? ` | network: queues waiting=${c.wire.delayed} max wait=${c.wire.maxWaitMs} ms never written=${c.wire.unsent}` : "") +
      (c.load ? ` | estimated module cost=${c.load.cpu}%${c.load.shed ? ` cut=${c.load.shed.join(",")}` : ""}` : "")
    : "";
  const kinds = Object.entries(win.byKind)
    .map(([k, n]) => `${k}=${rate(n)}/s`)
    .join("  ");
  console.log(
    `[collector] admin=${admin ? "yes" : "no"} batches(${modes || "none"})${watch}\n` +
      `[collector] players=${players.size} groups=${groupCount()} | ${kinds || "no events"}` +
      ` | deliveries=${rate(win.deliveries)}/s | batches=${rate(win.batches)}/s` +
      ` | network module→collector=${(win.bytesIn / secs / 1024).toFixed(0)} KB/s` +
      ` | payload size=${(win.payloadBytes / secs / 1024).toFixed(0)} KB/s` +
      ` | max lag=${win.maxLagMs} ms | dropped=${win.dropped} | invalid=${totals.invalid} | sequence gaps=${seqGaps}`,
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
    console.log(`[collector] admin ${admin ? "connected: detail requested" : "gone: idle"}`);
    res.writeHead(204).end();
    return;
  }
  if (req.method === "POST" && req.url?.startsWith("/trigger")) {
    pendingTrigger = new URL(req.url, "http://x").searchParams.get("reason") ?? "button";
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
  console.log(`[collector] listening on http://127.0.0.1:${PORT}/ingest (stats: /stats)`);
});

setInterval(report, REPORT_MS);

process.on("SIGINT", () => {
  console.log("\n[collector] one example of each kind and event name received:");
  for (const [key, e] of [...samples].sort(([a], [b]) => a.localeCompare(b)))
    console.log(`   ${key.padEnd(16)} ${JSON.stringify(e)}`);
  console.log("[collector] cause → effect link (share of sends carrying the cause):");
  for (const [key, [n, c]] of [...causeStats].sort(([a], [b]) => a.localeCompare(b)))
    console.log(`   ${key.padEnd(16)} ${((c / n) * 100).toFixed(1).padStart(5)}%  (${n})`);
  console.log("[collector] totals:", JSON.stringify({ ...totals, seqGaps }));
  process.exit(0);
});
