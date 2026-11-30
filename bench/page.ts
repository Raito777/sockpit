/**
 * Fausse page pour le banc d'essai : se branche sur le WebSocket /live du collecteur (ce qui le
 * fait passer le module en détail) et affiche toutes les 5 s le débit reçu et le retard.
 *
 *   npm run bench:page            (collecteur : npm run collector)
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
  if (msg.type === "hello") console.log(`[page] branchée, historique : ${msg.history!.reduce((n, b) => n + b.events.length, 0)} événements`);
  if (msg.type === "lag") skipped += msg.skipped!;
  if (msg.type !== "batches") return;
  const now = Date.now();
  for (const b of msg.batches!) {
    batches++;
    events += b.events.length;
    maxDelay = Math.max(maxDelay, now - b.t);
  }
});
ws.on("close", () => console.log("[page] collecteur fermé"));

setInterval(() => {
  const s = (Date.now() - start) / 1000;
  console.log(`[page] événements=${Math.round(events / s)}/s lots=${Math.round(batches / s)}/s réseau=${Math.round(bytes / s / 1024)} Ko/s retard max (module → page)=${maxDelay} ms sautés=${skipped}`);
  events = batches = bytes = maxDelay = 0;
  start = Date.now();
}, 5_000);
