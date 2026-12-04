/**
 * Recordings of the online demo, made by the real collector.
 *
 * Runs the page's fake game (packages/web/src/data/generator.ts) against an in-memory collector
 * (`createCollector`, SQLite in a temporary folder) on a simulated clock, raises the errors, then
 * saves the collector's API answers as static files for the demo page:
 *
 *   sessions.json          GET /api/sessions
 *   storage.json           GET /api/storage
 *   session-<id>.json      GET /api/sessions/:id            ({ session, batches })
 *   summary-<id>.md        GET /api/sessions/:id/summary?format=md
 *   demo.json              { now, crash, burst, freeze }: the simulated "now", and which session is which
 *
 * Nothing is written by hand: the demo shows exactly what Sockpit would. Same seed and same clock,
 * same files on every build. Times are those of the simulated clock: the page moves them to the
 * time it opens ("12 min ago").
 *
 * Three recordings:
 *   1. crash (featured): 48 players in 6 rooms, and 2 teams across rooms. A new version of the
 *      client sends `move` with another shape; one player reloads with it, and its first `move`
 *      (larger than the others) makes the server throw. 30 s before, 30 s after; the next moves of
 *      that player throw again (counted).
 *   2. burst: 40 players in 5 rooms, another error repeating for 10 minutes: one recording, the
 *      repeats counted (×347).
 *   3. freeze: 20 players, 4 groups and 2 teams, frozen by hand after 45 s.
 *
 * Usage: tsx --conditions=@sockpit/source --disable-warning=ExperimentalWarning scripts/demo-data.ts <folder>
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import type { Batch, ObsEvent } from "@sockpit/protocol";
import { createCollector } from "../packages/collector/src/collector.js";
import { FakeGame, SMALL, type Scenario } from "../packages/web/src/data/generator.js";

export const CRASH_REASON = "TypeError: Cannot read properties of undefined (reading 'x')";
export const BURST_REASON = "Error: Redis SET timed out after 2000 ms (key room:4f1c)";
/** total occurrences of the burst error (first one included) */
export const BURST_OCCURRENCES = 347;
/** budget: all files, gzip-compressed */
export const MAX_GZIP_BYTES = 3 * 1024 * 1024;

/** The games of the recordings: several rooms each (players spread over them), and teams across rooms. */
const CRASH_GAME: Scenario = { players: 48, groups: 6, parties: 2, seed: 42 };
const BURST_GAME: Scenario = { players: 40, groups: 5, seed: 11 };
const FREEZE_GAME: Scenario = { ...SMALL, seed: 7 };

/** Start of the simulated clock (any date: the page moves the times to when it opens). */
const BASE = Date.UTC(2026, 10, 30, 9, 0, 0);
const TICK = 100;

export interface DemoData {
  /** file name → content */
  files: Map<string, string>;
  ids: { crash: number; burst: number; freeze: number };
  /** total size of the files, gzip-compressed */
  gzipBytes: number;
}

export async function generateDemoData(): Promise<DemoData> {
  const realNow = Date.now;
  let now = BASE;
  Date.now = () => now;
  const dir = await mkdtemp(join(tmpdir(), "sockpit-demo-"));
  const collector = await createCollector({ dataPath: join(dir, "sessions.db") });
  const api = async (method: "GET" | "POST", url: string) => {
    const res = await collector.app.inject({ method, url });
    if (res.statusCode !== 200) throw new Error(`${method} ${url}: ${res.statusCode} ${res.body}`);
    return res.body;
  };
  const send = async (b: Batch) => {
    const res = await collector.app.inject({ method: "POST", url: "/ingest", payload: b });
    if (res.statusCode !== 200) throw new Error(`/ingest: ${res.statusCode} ${res.body}`);
  };
  /** Plays the game for `ms`; `each` may add events to a batch (the module's grouped repeats). */
  const play = async (game: FakeGame, ms: number, each?: (b: Batch) => void) => {
    const end = now + ms;
    let last: Batch | undefined;
    while (now < end) {
      now += TICK;
      last = game.next(now);
      each?.(last);
      await send(last);
    }
    return last!;
  };
  const triggerTime = (b: Batch) => b.events.find((e) => e.k === "trigger")?.t;
  const list = async () => JSON.parse(await api("GET", "/api/sessions")) as { id: number; kind: string; reason: string | null }[];

  try {
    /* ----- 3. Frozen by hand: 20 players, 4 groups and 2 teams, 45 s ----- */
    const small = new FakeGame(FREEZE_GAME);
    await play(small, 45_000);
    const frozen = JSON.parse(await api("POST", `/api/sessions/freeze?name=${encodeURIComponent("Team chat across rooms")}`)) as { id: number };

    /* ----- 2. Burst: the same error for 10 minutes, recorded once ----- */
    now += 2 * 3600_000;
    const burstGame = new FakeGame(BURST_GAME);
    await play(burstGame, 35_000);
    burstGame.trigger(BURST_REASON, "rejection");
    let firstAt = 0;
    await play(burstGame, 100, (b) => (firstAt = triggerTime(b) ?? firstAt));
    // The repeats, grouped by the module (one `trigger` with `count`), about every 10 s for 10 minutes.
    const repeats = BURST_OCCURRENCES - 1;
    const slots = 60;
    let sent = 0;
    let slot = 0;
    const repeat = (b: Batch) => {
      if (slot >= slots || b.t < firstAt + (slot + 1) * 10_000) return;
      slot++;
      const count = Math.round((repeats * slot) / slots) - sent;
      sent += count;
      b.events.push({ k: "trigger", t: b.t, source: "rejection", reason: BURST_REASON, count });
    };
    await play(burstGame, 31_000, repeat); // the recording: 30 s after the first one
    // Then the module idles (nobody watching): counters only, and the repeats.
    let seq = 1_000_000;
    while (slot < slots) {
      now += 1_000;
      const b: Batch = { v: 1, agent: burstGame.agent, seq: seq++, t: now, mode: "watch", dropped: 0, events: [] };
      repeat(b);
      await send(b);
    }

    /* ----- 1. Crash (featured): a new client's first move makes the server throw ----- */
    now += 2 * 3600_000 + 47 * 60_000;
    const game = new FakeGame(CRASH_GAME);
    await play(game, 38_000);
    game.upgradeClients(1, { crash: { reason: CRASH_REASON } });
    let crashAt: number | undefined;
    while (crashAt === undefined) {
      const b = await play(game, TICK);
      crashAt = triggerTime(b);
      if (now > BASE + 10 * 3600_000) throw new Error("the new client never moved");
    }
    await play(game, 31_000);
    const demoNow = now + 12 * 60_000;
    now = demoNow;

    /* ----- Files ----- */
    const sessions = await list();
    const id = (kind: string, reason?: string) => {
      const s = sessions.find((x) => x.kind === kind && (!reason || x.reason?.endsWith(reason)));
      if (!s) throw new Error(`no ${kind} session${reason ? ` for "${reason}"` : ""}`);
      return s.id;
    };
    const ids = { crash: id("trigger", CRASH_REASON), burst: id("trigger", BURST_REASON), freeze: frozen.id };
    const files = new Map<string, string>();
    files.set("sessions.json", JSON.stringify(sessions));
    files.set("storage.json", await api("GET", "/api/storage"));
    for (const s of sessions) {
      files.set(`session-${s.id}.json`, await api("GET", `/api/sessions/${s.id}`));
      files.set(`summary-${s.id}.md`, await api("GET", `/api/sessions/${s.id}/summary?format=md`));
    }
    files.set("demo.json", JSON.stringify({ now: demoNow, ...ids }));
    let gzipBytes = 0;
    for (const text of files.values()) gzipBytes += gzipSync(text).length;
    return { files, ids, gzipBytes };
  } finally {
    await collector.close();
    Date.now = realNow;
    await rm(dir, { recursive: true, force: true });
  }
}

/** Checks the story the demo tells; throws on the first problem. */
export function checkDemoData(data: DemoData) {
  const { files, ids } = data;
  const fail = (msg: string) => {
    throw new Error(`demo data: ${msg}`);
  };
  if (data.gzipBytes > MAX_GZIP_BYTES) fail(`${data.gzipBytes} bytes compressed, budget ${MAX_GZIP_BYTES}`);
  const sessions = JSON.parse(files.get("sessions.json")!) as { id: number; occurrences?: number; endedAt: number | null }[];
  if (sessions.length !== 3) fail(`${sessions.length} sessions instead of 3`);
  if (sessions.some((s) => s.endedAt === null)) fail("a session is still in progress");

  const crash = JSON.parse(files.get(`session-${ids.crash}.json`)!) as { batches: Batch[] };
  const events = crash.batches.flatMap((b) => b.events).sort((a, b) => a.t - b.t);
  const i = events.findIndex((e) => e.k === "trigger");
  if (i < 0) fail("the crash recording has no trigger");
  const trigger = events[i];
  if (trigger.t - events[0].t < 25_000) fail(`only ${trigger.t - events[0].t} ms recorded before the crash`);
  const lastIn = events.slice(0, i + 1).findLast((e) => e.k === "in") as Extract<ObsEvent, { k: "in" }> | undefined;
  if (!lastIn || lastIn.ev !== "move") fail("the last message before the crash is not a move");
  const sizes = events.filter((e): e is Extract<ObsEvent, { k: "in" }> => e.k === "in" && e.ev === "move").map((e) => e.bytes).sort((a, b) => a - b);
  const median = sizes[Math.floor(sizes.length / 2)];
  if (lastIn!.bytes <= median) fail(`the move before the crash (${lastIn!.bytes} B) is not larger than the median (${median} B)`);

  const burst = sessions.find((s) => s.id === ids.burst)!;
  if ((burst.occurrences ?? 0) !== BURST_OCCURRENCES) fail(`burst: ${burst.occurrences} occurrences instead of ${BURST_OCCURRENCES}`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const out = resolve(process.argv[2] ?? "packages/web/.demo-data");
  const data = await generateDemoData();
  checkDemoData(data);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  for (const [name, text] of data.files) await writeFile(join(out, name), text);
  console.log(`demo data: ${data.files.size} files in ${out}, ${(data.gzipBytes / 1024).toFixed(0)} KiB compressed (budget ${MAX_GZIP_BYTES / 1024} KiB)`);
}
