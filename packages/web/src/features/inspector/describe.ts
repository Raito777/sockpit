/**
 * What the inspector says about a message: a heading, a kind line, and the chain
 * cause → this message → written to the network. Plain text (names come from the game).
 */

import type { ObsEvent } from "@sockpit/protocol";
import { indexAt, type Recording } from "../../data/recording.js";
import { clock, eventName, short } from "../../data/describe.js";
import { KIND_NAMES } from "../../data/kinds.js";

/** Writes that waited longer than this are reported. */
export const SLOW_WRITE_MS = 200;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "state → 14 players in g-e4c7…", "move from KNwWja…" */
export function heading(e: ObsEvent): string {
  const ev = eventName(e);
  switch (e.k) {
    case "in":
      return `${ev || "message"} from ${short(e.sid)}`;
    case "out":
      return `${ev || "message"} → ${short(e.sid)}`;
    case "bcast":
      return `${ev || "message"} → ${plural(e.n, "player")}${e.groups.length ? ` in ${e.groups.map(short).join(", ")}` : ""}`;
    case "join":
      return `${short(e.sid)} joins ${short(e.group)}`;
    case "leave":
      return `${short(e.sid)} leaves ${short(e.group)}`;
    case "connect":
      return `${e.label ? `${e.label} (${short(e.sid)})` : short(e.sid)} connects`;
    case "disconnect":
      return `${short(e.sid)} disconnects`;
    case "wire":
      return `${short(e.sid)} waited ${e.waitMs} ms`;
    case "trigger":
      return e.reason;
  }
}

/** "Broadcast · 23:00:38.921 · 80 B × 14" */
export function kindLine(e: ObsEvent): string {
  const parts = [KIND_NAMES[e.k], clock(e.t)];
  if (e.k === "bcast") parts.push(`${e.bytes} B × ${e.n}`);
  else if ("bytes" in e) parts.push(`${e.bytes} B`);
  if (e.k === "trigger") parts.push(e.source);
  return parts.join(" · ");
}

/** "state sent to 14 players" + what is worth knowing about who got it. */
export function thisMessage(e: ObsEvent): { title: string; detail: string } {
  const ev = eventName(e);
  switch (e.k) {
    case "in":
      return { title: `${ev || "message"} received from ${short(e.sid)}`, detail: `${e.bytes} B, estimated` };
    case "out":
      return { title: `${ev || "message"} sent to ${short(e.sid)}`, detail: `${e.bytes} B, estimated` };
    case "bcast": {
      const excluded = e.except.length === 1 && e.from !== "server" && e.except[0] === e.from ? `${short(e.from)} excluded, as the sender` : e.except.length ? `${plural(e.except.length, "player")} excluded` : "";
      return { title: `${ev || "message"} sent to ${plural(e.n, "player")}`, detail: excluded || (e.groups.length ? "" : "to the whole namespace") };
    }
    case "disconnect":
      return { title: `Disconnected: ${e.reason}`, detail: e.unsent ? `${plural(e.unsent, "packet")} never written` : "" };
    case "wire":
      return { title: `${plural(e.packets, "packet")} written after ${e.waitMs} ms`, detail: "the network or the player was slow to take them" };
    case "trigger":
      return { title: e.reason, detail: e.count && e.count > 1 ? `${e.count} identical errors, grouped` : `from ${e.source}` };
    default:
      return { title: heading(e), detail: "" };
  }
}

/** Delayed writes to the recipients of a send, within the second after it. */
export function slowWrites(rec: Recording, e: ObsEvent): Extract<ObsEvent, { k: "wire" }>[] {
  if (e.k === "out") return rec.wireAfter(e.sid, e.t).filter((w): w is Extract<ObsEvent, { k: "wire" }> => w.k === "wire");
  if (e.k !== "bcast") return [];
  // A broadcast: who among its recipients waited (state of the groups at that time).
  const state = rec.stateAt(e.t);
  const recipients = new Set<string>();
  for (const c of state.clients.values()) if (!e.except.includes(c.sid) && (e.groups.length === 0 || e.groups.some((g) => c.groups.has(g)))) recipients.add(c.sid);
  const out: Extract<ObsEvent, { k: "wire" }>[] = [];
  const events = rec.events;
  for (let i = indexAt(events, e.t); i < events.length && events[i].t <= e.t + 1_000; i++) {
    const w = events[i];
    if (w.k === "wire" && recipients.has(w.sid)) out.push(w);
  }
  return out;
}

/** "1 player waited more than 200 ms" / "Written right away" */
export function writeSummary(writes: Extract<ObsEvent, { k: "wire" }>[]): { title: string; detail: string; slow: boolean } {
  const slow = writes.filter((w) => w.waitMs > SLOW_WRITE_MS);
  if (!writes.length) return { title: "Written right away", detail: "no wait reported within a second", slow: false };
  const worst = writes.reduce((a, b) => (b.waitMs > a.waitMs ? b : a));
  const detail = `${short(worst.sid)} ${worst.waitMs} ms · ${plural(worst.packets, "packet")}`;
  if (!slow.length) return { title: `${plural(writes.length, "player")} waited a little`, detail, slow: false };
  return { title: `${plural(new Set(slow.map((w) => w.sid)).size, "player")} waited more than ${SLOW_WRITE_MS} ms`, detail, slow: true };
}

/** How far back to look for the last message received before a trigger, and to size its kind. */
const BEFORE_TRIGGER_MS = 30_000;

export interface LastReceived {
  message: Extract<ObsEvent, { k: "in" }>;
  /** median size of the other messages of that kind in the 30 s before (undefined: too few) */
  usualBytes?: number;
  /** the sender connected this long before (undefined: before the recording) */
  connectedMs?: number;
}

/**
 * For a trigger: the last message the server received before it. Sockpit never sees the payload
 * nor the stack, so it can't say what threw; this message is where to look first (an uncaught
 * exception in a handler comes right after the message that ran it).
 */
export function lastReceivedBefore(rec: Recording, e: ObsEvent): LastReceived | undefined {
  if (e.k !== "trigger") return undefined;
  const events = rec.events;
  let i = indexAt(events, e.t);
  while (i < events.length && events[i] !== e && events[i].t === e.t) i++;
  let message: Extract<ObsEvent, { k: "in" }> | undefined;
  for (let j = Math.min(i, events.length) - 1; j >= 0 && events[j].t >= e.t - BEFORE_TRIGGER_MS; j--) {
    const x = events[j];
    if (x.k === "in") {
      message = x;
      break;
    }
  }
  if (!message) return undefined;
  const sizes: number[] = [];
  let connectedAt: number | undefined;
  for (let j = indexAt(events, e.t - BEFORE_TRIGGER_MS); j < events.length && events[j].t <= message.t; j++) {
    const x = events[j];
    if (x.k === "in" && x !== message && x.ev === message.ev) sizes.push(x.bytes);
    else if (x.k === "connect" && x.sid === message.sid) connectedAt = x.t;
  }
  sizes.sort((a, b) => a - b);
  return {
    message,
    usualBytes: sizes.length >= 5 ? sizes[Math.floor(sizes.length / 2)] : undefined,
    connectedMs: connectedAt !== undefined ? message.t - connectedAt : undefined,
  };
}

/** "45 B, larger than usual (27 B for a move) · its sender connected 2.1 s before" */
export function lastReceivedNote(x: LastReceived): string {
  const { message: m, usualBytes } = x;
  const parts: string[] = [];
  const name = eventName(m) || "message";
  if (usualBytes === undefined) parts.push(`${m.bytes} B`);
  else if (m.bytes >= usualBytes * 1.3) parts.push(`${m.bytes} B, larger than usual (${usualBytes} B for a ${name})`);
  else if (m.bytes <= usualBytes * 0.7) parts.push(`${m.bytes} B, smaller than usual (${usualBytes} B for a ${name})`);
  else parts.push(`${m.bytes} B, a usual size for a ${name}`);
  if (x.connectedMs !== undefined) parts.push(`its sender connected ${(x.connectedMs / 1000).toFixed(1)} s before`);
  return parts.join(" · ");
}
