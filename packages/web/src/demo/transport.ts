/**
 * Online demo: the collector's API answered in the page, without a server.
 *
 * - Recordings made by the real collector at build time (scripts/demo-data.ts), read from static
 *   files (`<base>demo-data/…`). Their times are moved to when the page opened ("12 min ago").
 * - Changes (rename, keep, delete) stay in memory: nothing is sent anywhere, and a reload brings
 *   the demo back as it was.
 * - Freeze, Record and the fake error make real recordings from the page's fake game, like the
 *   collector would (the last 5 minutes; 30 s before and after an error).
 * - No export (it takes the collector's SQLite): a link to install Sockpit instead.
 */

import type { Batch, ObsEvent } from "@sockpit/protocol";
import type { Transport, TransportAbout } from "../composables/useSessions.js";
import type { SessionInfo, StorageInfo } from "../data/live.js";

export const INSTALL_URL = "https://github.com/Raito777/sockpit#quick-start";

export const DEMO_ABOUT: TransportAbout = {
  badge: "Demo · simulated game",
  listNote: "Demo: nothing is sent anywhere. Changes stay in your browser and reset on reload.",
  installUrl: INSTALL_URL,
  records: true,
};

/** demo.json: the generator's "now" and which recording is which */
export interface DemoMeta {
  now: number;
  crash: number;
  burst: number;
  freeze: number;
}

const BLACK_BOX_MS = 5 * 60_000;
const MAX_RECORD_MS = 10 * 60_000;
const TRIGGER_BEFORE_MS = 30_000;
const TRIGGER_AFTER_MS = 30_000;
/** recordings made in the page: ids after those of the files */
const FIRST_LOCAL_ID = 1_000;
/** space per event in the collector's file, about (to show a size) */
const BYTES_PER_EVENT = 230;
/** keys holding a time (ms) in the API's answers */
const TIME_KEYS = new Set(["t", "from", "to", "startedAt", "endedAt", "until", "firstTriggerAt", "lastTriggerAt"]);

export interface DemoTransport extends Transport {
  about: TransportAbout;
  /** each batch of the fake game (black box, recordings in progress, errors) */
  record(b: Batch): void;
  /** called when the list changes by itself (an error recorded, a recording that ends) */
  onChange: (() => void) | undefined;
  /** demo.json, once loaded */
  meta(): Promise<DemoMeta | undefined>;
}

interface Local {
  info: SessionInfo;
  batches: Batch[];
}

/** Moves every time (ms) in an API answer by `shift`. */
export function shiftTimes<T>(value: T, shift: number): T {
  if (!shift) return value;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = TIME_KEYS.has(k) && typeof x === "number" ? x + shift : walk(x);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** Moves the dates of a Markdown summary (`2026-11-30T13:58:29.417Z`, `2026-11-30 13:58:29`). */
export function shiftText(text: string, shift: number): string {
  if (!shift) return text;
  return text
    .replace(/\b(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)/g, (iso) => new Date(Date.parse(iso) + shift).toISOString())
    .replace(/\b(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\b/g, (_m, d: string, t: string) => new Date(Date.parse(`${d}T${t}Z`) + shift).toISOString().slice(0, 19).replace("T", " "));
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const notFound = () => json({ error: "unknown session" }, 404);

export function createDemoTransport(options: {
  /** where the files are (`import.meta.env.BASE_URL + "demo-data/"`) */
  dataUrl: string;
  /** the page's clock */
  now?: () => number;
  /** reads a file (tests); default: fetch */
  load?: (url: string) => Promise<Response>;
}): DemoTransport {
  const now = options.now ?? Date.now;
  const load = options.load ?? ((url: string) => fetch(url));
  const openedAt = now();

  let metaP: Promise<DemoMeta | undefined> | undefined;
  const meta = () => (metaP ??= load(`${options.dataUrl}demo.json`).then((r) => (r.ok ? (r.json() as Promise<DemoMeta>) : undefined)).catch(() => undefined));
  const shift = async () => {
    const m = await meta();
    return m ? openedAt - m.now : 0;
  };
  const file = async (name: string, text = false) => {
    const r = await load(`${options.dataUrl}${name}`);
    if (!r.ok) return undefined;
    return text ? r.text() : r.json();
  };

  /* ----- In memory ----- */

  const deleted = new Set<number>();
  const patches = new Map<number, { name?: string; kept?: boolean }>();
  const local = new Map<number, Local>();
  /** in progress: planned end, kind */
  const active = new Map<number, { until: number }>();
  let nextId = FIRST_LOCAL_ID;
  let blackBox: Batch[] = [];

  const patched = (s: SessionInfo): SessionInfo => ({ ...s, ...patches.get(s.id) });

  async function list(): Promise<SessionInfo[]> {
    const files = ((await file("sessions.json")) ?? []) as SessionInfo[];
    const all = [...shiftTimes(files, await shift()), ...[...local.values()].map((l) => l.info)];
    return all.filter((s) => !deleted.has(s.id)).map(patched).sort((a, b) => b.startedAt - a.startedAt);
  }

  async function one(id: number): Promise<{ session: SessionInfo; batches: Batch[] } | undefined> {
    if (deleted.has(id)) return undefined;
    const l = local.get(id);
    if (l) return { session: patched(l.info), batches: l.batches };
    const data = (await file(`session-${id}.json`)) as { session: SessionInfo; batches: Batch[] } | undefined;
    if (!data) return undefined;
    const moved = shiftTimes(data, await shift());
    return { session: patched(moved.session), batches: moved.batches };
  }

  /* ----- Recordings made in the page ----- */

  function create(kind: SessionInfo["kind"], name: string, batches: Batch[], startedAt: number, until: number | null, reason: string | null = null): Local {
    const info: SessionInfo = {
      id: nextId++, name, kind, origin: kind === "trigger" ? "trigger" : "user", reason, startedAt, endedAt: null, until,
      batches: 0, events: 0, indexed: true, bytes: 0, kept: false,
    };
    const l: Local = { info, batches: [] };
    local.set(info.id, l);
    for (const b of batches) append(l, b);
    return l;
  }

  function append(l: Local, b: Batch) {
    l.batches.push(b);
    l.info = { ...l.info, batches: l.info.batches + 1, events: l.info.events + b.events.length, bytes: (l.info.events + b.events.length) * BYTES_PER_EVENT };
  }

  /** Ends a recording: its curve, players, groups and repeats, as the collector gives them. */
  function finish(l: Local, at: number) {
    active.delete(l.info.id);
    const events = l.batches.flatMap((b) => b.events).filter((e) => e.t <= at);
    const start = Math.min(l.info.startedAt, events[0]?.t ?? Infinity);
    const span = Math.max(1, at - start);
    const slices = new Array<number>(40).fill(0);
    const players = new Set<string>();
    const groups = new Set<string>();
    const triggers: Extract<ObsEvent, { k: "trigger" }>[] = [];
    for (const e of events) {
      if (e.k === "in" || e.k === "out" || e.k === "bcast") slices[Math.min(39, Math.floor(((e.t - start) / span) * 40))]++;
      if ("sid" in e) players.add(e.sid);
      if (e.k === "join" || e.k === "leave") groups.add(e.group);
      if (e.k === "trigger") triggers.push(e);
    }
    for (const b of l.batches) for (const nsp of Object.values(b.snapshot?.namespaces ?? {})) for (const x of nsp.sockets) x.groups.forEach((g) => groups.add(g));
    const top = Math.max(1, ...slices);
    l.info = {
      ...l.info,
      startedAt: start,
      endedAt: at,
      profile: slices.map((n) => Math.round((n / top) * 100) / 100),
      players: players.size,
      groups: groups.size,
      ...(triggers.length
        ? { occurrences: triggers.reduce((n, e) => n + (e.count ?? 1), 0), firstTriggerAt: triggers[0].t, lastTriggerAt: triggers.at(-1)!.t }
        : {}),
    };
  }

  function record(b: Batch) {
    // A new fake game (scenario changed): its black box starts again.
    if (b.seq === 0) blackBox = [];
    blackBox.push(b);
    while (blackBox.length && blackBox[0].t < b.t - BLACK_BOX_MS) blackBox.shift();
    let changed = false;
    for (const [id, r] of active) {
      const l = local.get(id)!;
      if (b.t > r.until) {
        finish(l, r.until);
        changed = true;
      } else append(l, b);
    }
    for (const e of b.events) {
      if (e.k !== "trigger") continue;
      // During a "trigger" recording, another error extends it (the collector's merge).
      const running = [...active.entries()].find(([id]) => local.get(id)!.info.kind === "trigger");
      if (running) {
        running[1].until = Math.min(Math.max(running[1].until, e.t + TRIGGER_AFTER_MS), local.get(running[0])!.info.startedAt + MAX_RECORD_MS);
        continue;
      }
      const from = e.t - TRIGGER_BEFORE_MS;
      const l = create("trigger", "", blackBox.filter((x) => x.t >= from), from, e.t + TRIGGER_AFTER_MS, `${e.source}: ${e.reason}`);
      active.set(l.info.id, { until: e.t + TRIGGER_AFTER_MS });
      changed = true;
    }
    if (changed) transport.onChange?.();
  }

  function freeze(name: string): SessionInfo | undefined {
    if (!blackBox.length) return undefined;
    const at = blackBox.at(-1)!.t;
    const l = create("freeze", name, [...blackBox], blackBox[0].t, null);
    finish(l, at);
    return l.info;
  }

  function startRecording(name: string): SessionInfo {
    const t = blackBox.at(-1)?.t ?? now();
    const l = create("manual", name, [], t, t + MAX_RECORD_MS);
    active.set(l.info.id, { until: t + MAX_RECORD_MS });
    return l.info;
  }

  /** A short summary for a recording made in the page (the collector's analysis isn't here). */
  function localSummary(l: Local): string {
    const s = l.info;
    const iso = (t: number | null) => (t === null ? "(in progress)" : new Date(t).toISOString());
    return [
      `# Session Sockpit ${s.id}${s.name ? ` — ${s.name}` : ""}`,
      "",
      `- ${s.kind} (${s.origin})${s.reason ? `, reason: ${s.reason}` : ""}`,
      `- from ${iso(s.startedAt)} to ${iso(s.endedAt)} (UTC)`,
      `- ${s.players ?? "?"} player(s) · ${s.groups ?? "?"} group(s) · ${s.events} events`,
      "",
      "Recorded in the online demo, from a simulated game in your browser. A Sockpit collector adds the full analysis",
      "here: heaviest types, top senders and recipients, delayed writes, players without a group, repeated errors.",
      "",
    ].join("\n");
  }

  /* ----- The API ----- */

  async function handle(path: string, init?: RequestInit): Promise<Response> {
    const url = new URL(path, "http://demo.invalid");
    const method = (init?.method ?? "GET").toUpperCase();
    const p = url.pathname;
    const m = /^\/api\/sessions\/(\d+)(\/[a-z]+)?$/.exec(p);
    const id = m ? Number(m[1]) : NaN;

    if (method === "GET" && p === "/api/sessions") return json(await list());
    if (method === "GET" && p === "/api/storage") {
      const st = ((await file("storage.json")) ?? { fileBytes: 0, freeBytes: 0 }) as StorageInfo;
      const extra = [...local.values()].reduce((n, l) => n + (l.info.bytes ?? 0), 0);
      return json({ ...st, fileBytes: st.fileBytes + extra });
    }
    if (method === "GET" && p === "/api/blackbox") return json({ t: now(), blackBoxMs: BLACK_BOX_MS, batches: blackBox });
    if (method === "POST" && p === "/api/sessions/freeze") {
      const s = freeze(url.searchParams.get("name") ?? "");
      return s ? json(s) : json({ error: "black box empty" }, 409);
    }
    if (method === "POST" && p === "/api/sessions/record") return json(startRecording(url.searchParams.get("name") ?? ""));
    if (method === "POST" && p === "/api/trigger") return json({ agents: 1, reason: url.searchParams.get("reason") ?? "page button" });

    if (m && method === "POST" && m[2] === "/stop") {
      const l = local.get(id);
      if (!l || !active.has(id)) return json({ error: "no recording in progress for this session" }, 409);
      finish(l, blackBox.at(-1)?.t ?? now());
      return json(l.info);
    }
    if (m && method === "GET" && m[2] === "/summary") {
      if (deleted.has(id)) return notFound();
      const l = local.get(id);
      if (l) return new Response(localSummary(l), { headers: { "content-type": "text/markdown; charset=utf-8" } });
      const text = (await file(`summary-${id}.md`, true)) as string | undefined;
      return text === undefined ? notFound() : new Response(shiftText(text, await shift()), { headers: { "content-type": "text/markdown; charset=utf-8" } });
    }
    if (m && !m[2]) {
      const data = await one(id);
      if (!data) return notFound();
      if (method === "GET") return json(data);
      if (method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { name?: string; kept?: boolean };
        patches.set(id, { ...patches.get(id), ...(body.name !== undefined ? { name: body.name.trim() } : {}), ...(body.kept !== undefined ? { kept: body.kept } : {}) });
        return json(patched(data.session));
      }
      if (method === "DELETE") {
        deleted.add(id);
        active.delete(id);
        local.delete(id);
        return json({ deleted: id });
      }
    }
    return json({ error: "not available in the demo" }, 404);
  }

  const transport: DemoTransport = {
    about: DEMO_ABOUT,
    fetch: handle,
    exportUrl: () => null,
    record,
    onChange: undefined,
    meta,
  };
  return transport;
}
