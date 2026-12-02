/**
 * What the timeline draws, computed from the recording (pure functions, tested):
 * volume per second for each kind of message, time labels, and the notable moments of a
 * recording (traffic spike, slowest network write, the error).
 */

import type { ObsEvent } from "@sockpit/protocol";
import { indexAt, type Recording } from "../../data/recording.js";
import { short } from "../../data/describe.js";

export interface SeriesPoint {
  /** start of the second (ms) */
  t: number;
  in: number;
  out: number;
  bcast: number;
}

/**
 * Messages per second between `from` and `to` (ms), seconds without traffic at zero.
 * The second in progress (`liveEdge`) is left out, otherwise the curves dive on the right.
 * More seconds than `maxPoints`: grouped, keeping the peak of each group.
 */
export function seriesBetween(rec: Recording, from: number, to: number, opts: { maxPoints?: number; liveEdge?: boolean } = {}): SeriesPoint[] {
  const s0 = Math.floor(from / 1000);
  let s1 = Math.floor(to / 1000);
  if (opts.liveEdge) s1 -= 1;
  const out: SeriesPoint[] = [];
  for (let s = s0; s <= s1; s++) {
    const b = rec.buckets.get(s);
    out.push({ t: s * 1000, in: b?.in ?? 0, out: b?.out ?? 0, bcast: b?.bcast ?? 0 });
  }
  const max = opts.maxPoints ?? 1_200;
  if (out.length <= max) return out;
  const step = Math.ceil(out.length / max);
  const grouped: SeriesPoint[] = [];
  for (let i = 0; i < out.length; i += step) {
    const g = out.slice(i, i + step);
    grouped.push({ t: g[0].t, in: Math.max(...g.map((p) => p.in)), out: Math.max(...g.map((p) => p.out)), bcast: Math.max(...g.map((p) => p.bcast)) });
  }
  return grouped;
}

export interface Tick {
  t: number;
  label: string;
}

const STEPS_S = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
const p2 = (n: number) => String(n).padStart(2, "0");

/**
 * Time labels: about `count` of them, on round seconds. The first one is the full time
 * ("23:00:10"), the next ones only what changes (":20", "01:00").
 */
export function timeTicks(from: number, to: number, count = 5): Tick[] {
  const span = (to - from) / 1000;
  if (!(span > 0)) return [];
  const step = STEPS_S.find((s) => span / s <= count) ?? STEPS_S[STEPS_S.length - 1];
  const ticks: Tick[] = [];
  let prev: Date | undefined;
  for (let s = Math.ceil(from / 1000 / step) * step; s * 1000 <= to; s += step) {
    const d = new Date(s * 1000);
    let label: string;
    if (!prev) label = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    else if (prev.getHours() !== d.getHours()) label = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
    else if (prev.getMinutes() !== d.getMinutes() || step >= 60) label = `${p2(d.getHours())}:${p2(d.getMinutes())}${d.getSeconds() ? `:${p2(d.getSeconds())}` : ""}`;
    else label = `:${p2(d.getSeconds())}`;
    ticks.push({ t: s * 1000, label });
    prev = d;
  }
  return ticks;
}

/** Labels relative to now, for the live view: "−30 s", "−20 s"… or "−5:00", "−4:00"… */
export function relativeTicks(spanMs: number): { offset: number; label: string }[] {
  if (spanMs <= 60_000) {
    const step = spanMs <= 30_000 ? 10_000 : 20_000;
    const out: { offset: number; label: string }[] = [];
    for (let o = -spanMs; o < 0; o += step) out.push({ offset: o, label: `−${-o / 1000} s` });
    return out;
  }
  const out: { offset: number; label: string }[] = [];
  for (let o = -spanMs; o < 0; o += 60_000) out.push({ offset: o, label: `−${-o / 60_000}:00` });
  return out;
}

export interface Moment {
  key: string;
  t: number;
  /** "−11 s", "−5 ms", "0 s", "+12 s": relative to the error (or to the start) */
  offset: string;
  text: string;
  tone: "neutral" | "error";
  /** message to select when clicked */
  event?: ObsEvent;
}

/** "−11 s", "−240 ms", "0 s", "+1.5 s" */
export function offsetText(ms: number): string {
  const sign = ms < 0 ? "−" : ms > 0 ? "+" : "";
  const a = Math.abs(ms);
  if (a === 0) return "0 s";
  if (a < 1_000) return `${sign}${Math.round(a)} ms`;
  if (a < 10_000) return `${sign}${(Math.round(a / 100) / 10).toString()} s`;
  return `${sign}${Math.round(a / 1000)} s`;
}

/** Triggers of the recording (the errors), in time order. */
export const triggersOf = (rec: Recording): Extract<ObsEvent, { k: "trigger" }>[] =>
  rec.events.filter((e): e is Extract<ObsEvent, { k: "trigger" }> => e.k === "trigger");

/**
 * Notable moments of a recording, shown under the timeline: the busiest second (if it stands
 * out), the longest wait for a network write, and the error.
 */
export function notableMoments(rec: Recording): Moment[] {
  const events = rec.events;
  if (!events.length) return [];
  const triggers = triggersOf(rec);
  const origin = triggers[0]?.t ?? events[0].t;
  const out: Moment[] = [];

  // Busiest second, when it is well above the usual (median).
  const totals = [...rec.buckets.entries()].map(([s, b]) => ({ s, n: b.in + b.out + b.bcast }));
  if (totals.length >= 5) {
    const sorted = totals.map((x) => x.n).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const peak = totals.reduce((a, b) => (b.n > a.n ? b : a));
    if (peak.n >= 20 && peak.n > median * 1.5) {
      const t0 = peak.s * 1000;
      const group = busiestGroup(events, t0, t0 + 1000);
      out.push({
        key: "spike",
        t: t0,
        offset: offsetText(t0 - origin),
        text: `Spike: ${peak.n.toLocaleString("en-US")} messages/s${group ? ` in ${short(group)}` : ""}`,
        tone: "neutral",
      });
    }
  }

  // Longest wait for a network write.
  let slow: Extract<ObsEvent, { k: "wire" }> | undefined;
  for (const e of events) if (e.k === "wire" && (!slow || e.waitMs > slow.waitMs)) slow = e;
  if (slow && slow.waitMs >= 50) {
    out.push({ key: "wire", t: slow.t, offset: offsetText(slow.t - origin), text: `${short(slow.sid)} waited ${slow.waitMs} ms for a network write`, tone: "neutral", event: slow });
  }

  if (triggers.length) {
    out.push({ key: "error", t: triggers[0].t, offset: "0 s", text: triggers.length > 1 ? `The error (${triggers.length} in this recording)` : "The error", tone: "error", event: triggers[0] });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Group that received the most broadcasts between two times. */
function busiestGroup(events: readonly ObsEvent[], from: number, to: number): string | undefined {
  const n = new Map<string, number>();
  for (let i = indexAt(events, from); i < events.length && events[i].t < to; i++) {
    const e = events[i];
    if (e.k === "bcast") for (const g of e.groups) n.set(g, (n.get(g) ?? 0) + e.n);
  }
  let best: string | undefined;
  let max = 0;
  for (const [g, v] of n) if (v > max) [best, max] = [g, v];
  return best;
}
