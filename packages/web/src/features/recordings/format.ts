/**
 * How a recording is described on the page: title, kind, date, duration, repeats.
 * Plain text only (the reason comes from the game).
 */

import type { SessionInfo } from "../../data/live.js";
import { formatBytes } from "../../data/describe.js";

const nf = new Intl.NumberFormat("en-US");
const dayFmt = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const timeFmt = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const secFmt = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

export const num = (n: number) => nf.format(n);

/** "Dec 1, 23:00" */
export const dayTime = (t: number) => `${dayFmt.format(t)}, ${timeFmt.format(t)}`;
/** "Dec 1, 23:00:38" */
export const dayTimeSec = (t: number) => `${dayFmt.format(t)}, ${secFmt.format(t)}`;
/** "23:12" */
export const hourMin = (t: number) => timeFmt.format(t);
/** "23:14:10" */
export const hms = (t: number) => secFmt.format(t);

/** "0:46", "9:12", "1:02:05" */
export function clockDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** "46 s", "5 min", "2 h 05" */
export function spanText(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec} s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  return `${Math.floor(sec / 3600)} h ${String(Math.round((sec % 3600) / 60)).padStart(2, "0")}`;
}

/** Error message without the "error: " prefix the module adds to an uncaught exception. */
const reasonText = (r: string) => r.replace(/^(error|exception|rejection):\s*/i, "");

/** Title: its name, otherwise the reason of the trigger, otherwise what made it. */
export function recordingTitle(s: SessionInfo): string {
  if (s.name) return s.name;
  if (s.reason) return reasonText(s.reason);
  if (s.kind === "freeze") return "Last 5 minutes";
  return s.endedAt === null ? "Recording in progress" : "Manual recording";
}

/** "Triggered", "Frozen", "Recorded", "Recorded by AI" */
export function recordingKind(s: SessionInfo): string {
  if (s.origin === "mcp") return "Recorded by AI";
  return { trigger: "Triggered", freeze: "Frozen", manual: "Recorded" }[s.kind];
}

export const duration = (s: SessionInfo, now = Date.now()) => (s.endedAt ?? now) - s.startedAt;

/** "0:46 · 6,435 messages · 1.2 MB" */
export function recordingMeta(s: SessionInfo, now = Date.now()): string {
  const parts = [clockDuration(duration(s, now)), `${num(s.events)} messages`];
  if (s.bytes !== undefined) parts.push(formatBytes(s.bytes));
  return parts.join(" · ");
}

/** An error that came back: "×348", with the time of the last one. */
export function repeats(s: SessionInfo): { count: string; until: string; label: string } | null {
  if (!s.occurrences || s.occurrences < 2) return null;
  const last = s.lastTriggerAt ? hourMin(s.lastTriggerAt) : "";
  return {
    count: `×${num(s.occurrences)}`,
    until: last ? `until ${last}` : "",
    label: `Same error ${num(s.occurrences)} times in all${last ? `, the last at ${last}` : ""}. Only the first one was recorded.`,
  };
}

/** "captured on an unhandled rejection" (what made the recording) */
export function capturedBy(s: SessionInfo): string {
  if (s.origin === "mcp") return "recorded by an AI agent";
  if (s.kind === "freeze") return "frozen from the black box";
  if (s.kind === "manual") return "recorded by hand";
  const r = (s.reason ?? "").toLowerCase();
  if (r.includes("rejection")) return "captured on an unhandled rejection";
  if (r.startsWith("error") || r.includes("exception")) return "captured on an uncaught error";
  return "captured on a trigger";
}

/** A recording that is neither in progress nor kept can be replaced by a newer one. */
export const isKept = (s: SessionInfo) => s.kept === true;
