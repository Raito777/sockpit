/**
 * Texts shown for an event. Everything is plain text: event and group names
 * come from the game's clients, the page never interprets them as HTML.
 */

import type { ObsEvent } from "@sockpit/protocol";

export const KIND_LABELS: Record<ObsEvent["k"], string> = {
  connect: "connect",
  disconnect: "disconnect",
  join: "join",
  leave: "leave",
  in: "received",
  out: "sent",
  bcast: "broadcast",
  wire: "network",
  trigger: "trigger",
};

export const KINDS = Object.keys(KIND_LABELS) as ObsEvent["k"][];

/** Client id shortened for reading (the first 6 characters). */
export function short(sid: string): string {
  return sid.length > 8 ? `${sid.slice(0, 6)}…` : sid;
}

export function clock(t: number): string {
  const d = new Date(t);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** Event name, or nothing for kinds that have none. */
export function eventName(e: ObsEvent): string {
  return "ev" in e && e.ev !== undefined ? e.ev : "";
}

/** Source → destination, on one line. */
export function route(e: ObsEvent): string {
  switch (e.k) {
    case "in":
      return `${short(e.sid)} → server`;
    case "out":
      return `server → ${short(e.sid)}`;
    case "bcast": {
      const from = e.from === "server" ? "server" : short(e.from);
      const to = e.groups.length ? e.groups.map(short).join(", ") : "all";
      return `${from} → ${to} (${e.n})`;
    }
    case "join":
      return `${short(e.sid)} joins ${short(e.group)}`;
    case "leave":
      return `${short(e.sid)} leaves ${short(e.group)}`;
    case "connect":
      return e.label ? `${short(e.sid)} (${e.label})` : short(e.sid);
    case "disconnect":
      return `${short(e.sid)}: ${e.reason}${e.unsent ? `, ${e.unsent} packets never written` : ""}`;
    case "wire":
      return `${short(e.sid)}: ${e.packets} packets written after ${e.waitMs} ms`;
    case "trigger":
      return `${e.source}: ${e.reason}${e.count && e.count > 1 ? ` (×${e.count})` : ""}`;
  }
}

export function sizeText(e: ObsEvent): string {
  return "bytes" in e ? `${e.bytes} B` : "";
}

/** Readable size: "820 KB", "4.2 MB", "48 MB", "1.3 GB" (at least 1 KB if non-zero). */
export function formatBytes(n: number): string {
  const f = (v: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: v < 10 ? 1 : 0 }).format(v);
  if (n <= 0) return "0 KB";
  if (n < 1024 * 1024) return `${f(Math.max(1, n / 1024))} KB`;
  if (n < 1024 ** 3) return `${f(n / 1024 ** 2)} MB`;
  return `${f(n / 1024 ** 3)} GB`;
}
