/**
 * Fake page for the benchmark: connects to the collector's /live WebSocket (which
 * switches the module to detail) and prints the received rate and lag every 5 s.
 *
 *   npm run bench:page            (collector: npm run collector)
 */

import WebSocket from "ws";
import type { Batch } from "@sockpit/protocol";

const url = process.env.LIVE_URL ?? "ws://127.0.0.1:4700/live";
const ws = new WebSocket(url);
let events = 0;
let batches = 0;
let bytes = 0;
let maxDelay = 0;
let skipped = 0;
let start = Date.now();

ws.on("message", (data) => {
  const text = String(data);
  bytes += text.length;
  const msg = JSON.parse(text) as { type: string; history?: Batch[]; batches?: Batch[]; skipped?: number };
  if (msg.type === "hello") console.log(`[page] connected, history: ${msg.history!.reduce((n, b) => n + b.events.length, 0)} events`);
  if (msg.type === "lag") skipped += msg.skipped!;
  if (msg.type !== "batches") return;
  const now = Date.now();
  for (const b of msg.batches!) {
    batches++;
    events += b.events.length;
    maxDelay = Math.max(maxDelay, now - b.t);
  }
});
ws.on("close", () => console.log("[page] collector closed"));

setInterval(() => {
  const s = (Date.now() - start) / 1000;
  console.log(`[page] events=${Math.round(events / s)}/s batches=${Math.round(batches / s)}/s network=${Math.round(bytes / s / 1024)} KB/s max lag (module → page)=${maxDelay} ms skipped=${skipped}`);
  events = batches = bytes = maxDelay = 0;
  start = Date.now();
}, 5_000);
