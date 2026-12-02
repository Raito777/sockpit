/** Recorded sessions: freeze, record and stop, trigger, replay, retention, persistence. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Batch, ObsEvent } from "@sockpit/protocol";
import { createCollector, type CollectorOptions } from "../src/collector.js";
import { SessionStore, type SessionInfo } from "../src/sessions.js";

const agent = { id: "game:1", host: "game", pid: 1, lib: "socket.io" };
let seq = 0;
const batch = (events: ObsEvent[] = []): Batch => ({ v: 1, agent, seq: seq++, t: Date.now(), mode: "detail", dropped: 0, events });
const move = (): ObsEvent => ({ k: "in", t: Date.now(), ns: "/", sid: "A", ev: "move", bytes: 10 });

async function start(opts: CollectorOptions = {}) {
  seq = 0;
  const c = await createCollector({ liveIntervalMs: 20, ...opts });
  const post = (b: Batch) => c.app.inject({ method: "POST", url: "/ingest", payload: b });
  const api = async (method: "GET" | "POST" | "DELETE", url: string) => c.app.inject({ method, url });
  return { c, post, api };
}

test("freezing the black box: a finished session with the batches of the last seconds", async () => {
  const { c, post, api } = await start();
  try {
    assert.equal((await api("POST", "/api/sessions/freeze")).statusCode, 409, "black box empty");
    for (let i = 0; i < 5; i++) await post(batch([move(), move()]));
    const res = await api("POST", "/api/sessions/freeze?name=" + encodeURIComponent("lobby lag"));
    const s = res.json() as SessionInfo;
    assert.equal(s.kind, "freeze");
    assert.equal(s.name, "lobby lag");
    assert.equal(s.batches, 5);
    assert.equal(s.events, 10);
    assert.ok(s.endedAt);
    const full = (await api("GET", `/api/sessions/${s.id}`)).json() as { session: SessionInfo; batches: Batch[] };
    assert.equal(full.batches.flatMap((b) => b.events).length, 10, "rebuilt batches: all events");
    assert.equal(full.batches[0].events[0].k, "in");
    assert.deepEqual(full.batches.map((b) => b.seq), full.batches.map((_, i) => i), "numbers in sequence, without gaps");
  } finally {
    await c.close();
  }
});

test("record then stop; automatic stop at the maximum duration", async () => {
  const { c, post, api } = await start({ maxRecordMs: 150 });
  try {
    await post(batch([move()])); // before: not in the session
    const s = (await api("POST", "/api/sessions/record")).json() as SessionInfo;
    assert.equal(s.endedAt, null);
    await post(batch([move()]));
    await post(batch([move(), move()]));
    const stopped = (await api("POST", `/api/sessions/${s.id}/stop`)).json() as SessionInfo;
    assert.equal(stopped.events, 3);
    assert.ok(stopped.endedAt);
    await post(batch([move()]));
    assert.equal(c.sessions.get(s.id)!.events, 3, "nothing after the stop");
    assert.equal((await api("POST", `/api/sessions/${s.id}/stop`)).statusCode, 409);

    const auto = (await api("POST", "/api/sessions/record")).json() as SessionInfo;
    await sleep(1_300);
    assert.ok(c.sessions.get(auto.id)!.endedAt, "stopped on its own after the maximum duration");
  } finally {
    await c.close();
  }
});

test("module trigger: 30 s before (black box) and 30 s after, a single session if it repeats", async () => {
  const { c, post } = await start({ triggerBeforeMs: 5_000, triggerAfterMs: 200 });
  try {
    const t0 = Date.now();
    await post(batch([move()]));
    await post(batch([move(), { k: "trigger", t: Date.now(), source: "error", reason: "TypeError: x is undefined" }]));
    await post(batch([move()]));
    await post(batch([{ k: "trigger", t: Date.now(), source: "game", reason: "again" }]));
    const list = c.sessions.list();
    assert.equal(list.length, 1, "a trigger during the recording extends it");
    assert.equal(list[0].kind, "trigger");
    assert.equal(list[0].reason, "error: TypeError: x is undefined");
    await sleep(1_300);
    await post(batch([move()]));
    const s = c.sessions.get(list[0].id)!;
    assert.ok(s.endedAt);
    assert.equal(s.batches, 4, "the batch before, the trigger's, and the next two");
    assert.ok(s.startedAt >= t0, "the start is the first event kept, not 30 s before if the black box covers less");
  } finally {
    await c.close();
  }
});

const trig = (reason: string, source: "error" | "game" | "anomaly" | "collector" = "error", count?: number): ObsEvent =>
  ({ k: "trigger", t: Date.now(), source, reason, ...(count ? { count } : {}) });

test("burst: a repeat during the session is counted without extending it, a different trigger extends it", async () => {
  const { c, post } = await start({ triggerBeforeMs: 5_000, triggerAfterMs: 300 });
  try {
    await post(batch([move(), trig("Error: player 12 not found")]));
    const s0 = c.sessions.list()[0];
    const until0 = s0.until!;
    await sleep(100);
    await post(batch([trig("Error: player 13 not found"), trig("Error: player 14 not found", "error", 40)]));
    assert.equal(c.sessions.list().length, 1);
    let s = c.sessions.get(s0.id)!;
    assert.equal(s.occurrences, 42, "1 + 1 + 40 grouped by the module");
    await sleep(100);
    await post(batch([trig("RangeError: bad index")]));
    assert.equal(c.sessions.list().length, 1, "a different error during the recording: merged");
    s = c.sessions.get(s0.id)!;
    assert.equal(s.occurrences, 43);
    await sleep(600);
    await post(batch([move()]));
    s = c.sessions.get(s0.id)!;
    assert.ok(s.endedAt, "ended");
    // Ends 300 ms after the RangeError (extension), not after the repeats.
    assert.ok(s.endedAt! > until0 + 150, "extended by the different trigger");
    const replay = c.sessions.replay(s0.id).flatMap((b) => b.events).filter((e) => e.k === "trigger");
    assert.deepEqual(replay.map((e) => (e.k === "trigger" ? e.count ?? null : "?")), [null, null, 40, null], "the module's count survives storage and replay");
  } finally {
    await c.close();
  }
});

test("the same error after its session: counted on that session, no new recording", async () => {
  const { c, post, api } = await start({ triggerBeforeMs: 1_000, triggerAfterMs: 100 });
  try {
    await post(batch([move(), trig("disconnection burst: 23 in 5 s (transport close)", "anomaly")]));
    await sleep(250);
    await post(batch([move()])); // end of the session
    const [s0] = c.sessions.list();
    assert.ok(s0.endedAt);
    for (let i = 0; i < 5; i++) await post(batch([trig(`disconnection burst: ${30 + i} in 5 s (transport close)`, "anomaly")]));
    await post(batch([trig("whatever", "anomaly", 300)]));
    assert.equal(c.sessions.list().length, 2, "a different reason still records");
    const s = c.sessions.get(s0.id)!;
    assert.equal(s.occurrences, 6);
    assert.ok(s.lastTriggerAt! > s.endedAt!);
    const sum = (await api("GET", `/api/sessions/${s0.id}/summary`)).json() as { trigger_groups: { occurrences: number }[]; notes: string[] };
    assert.equal(sum.trigger_groups[0].occurrences, 6);
    assert.match(sum.notes[0], /happened 6 times .* recorded once/);
    const md = (await api("GET", `/api/sessions/${s0.id}/summary?format=md`)).body;
    assert.match(md, /## Repeated errors/);
    // Deleting the session re-arms the recording of this error.
    await api("DELETE", `/api/sessions/${s0.id}`);
    await sleep(150);
    await post(batch([trig("disconnection burst: 99 in 5 s (transport close)", "anomaly")]));
    const reasons = c.sessions.list().map((x) => x.reason);
    assert.ok(reasons.includes("anomaly: disconnection burst: 99 in 5 s (transport close)"));
  } finally {
    await c.close();
  }
});

test("grouping: regroupMs 0 records again, the page button is never grouped, the window slides", async () => {
  const off = await start({ triggerAfterMs: 50, regroupMs: 0 });
  try {
    await off.post(batch([trig("boom")]));
    await sleep(120);
    await off.post(batch([move()]));
    await off.post(batch([trig("boom")]));
    assert.equal(off.c.sessions.list().length, 2);
  } finally {
    await off.c.close();
  }
  const on = await start({ triggerAfterMs: 50, regroupMs: 200 });
  try {
    await on.post(batch([trig("page button", "collector")]));
    await sleep(120);
    await on.post(batch([move()]));
    await on.post(batch([trig("page button", "collector")]));
    assert.equal(on.c.sessions.list().length, 2, "a deliberate trigger always records");
    await sleep(120);
    await on.post(batch([move()]));
    await on.post(batch([trig("boom")]));
    await sleep(120);
    await on.post(batch([move()]));
    await sleep(120);
    await on.post(batch([trig("boom")])); // 240 ms after the previous occurrence: beyond regroupMs
    assert.equal(on.c.sessions.list().length, 4, "beyond regroupMs since the last occurrence: recorded again");
  } finally {
    await on.c.close();
  }
});

test("trigger groups: exported with the session, described in the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sockpit-groups-"));
  const { c, post } = await start({ triggerAfterMs: 50 });
  try {
    await post(batch([move(), trig("Error: lost 3 frames")]));
    await sleep(120);
    await post(batch([move()]));
    await post(batch([trig("Error: lost 7 frames", "error", 9)]));
    const [s] = c.sessions.list();
    const file = join(dir, "x.db");
    c.sessions.exportSession(s.id, file);
    const db = new DatabaseSync(file);
    try {
      assert.deepEqual({ ...db.prepare("SELECT reason, occurrences FROM trigger_groups").get() as object }, { reason: "Error: lost 3 frames", occurrences: 10 });
      assert.equal((db.prepare("SELECT trigger_occurrences FROM session_overview").get() as { trigger_occurrences: number }).trigger_occurrences, 10);
      assert.equal((db.prepare("SELECT occurrences FROM events WHERE kind = 'trigger'").get() as { occurrences: number }).occurrences, 1);
      const undocumented = db.prepare(`SELECT name FROM pragma_table_xinfo('trigger_groups') WHERE name NOT IN
        (SELECT column_name FROM sockpit_columns WHERE table_name = 'trigger_groups')`).all();
      assert.deepEqual(undocumented, []);
    } finally {
      db.close();
    }
  } finally {
    await c.close();
  }
});

test("deletion, bounded retention, and persistence after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sockpit-db-"));
  const dataPath = join(dir, "sockpit.db");
  const first = await start({ dataPath });
  await first.post(batch([move()]));
  const a = (await first.api("POST", "/api/sessions/freeze")).json() as SessionInfo;
  const b = (await first.api("POST", "/api/sessions/freeze")).json() as SessionInfo;
  const open = (await first.api("POST", "/api/sessions/record")).json() as SessionInfo;
  assert.equal((await first.api("DELETE", `/api/sessions/${a.id}`)).statusCode, 200);
  assert.equal((await first.api("DELETE", `/api/sessions/${a.id}`)).statusCode, 404);
  await first.c.close();

  const second = await start({ dataPath });
  try {
    const ids = second.c.sessions.list().map((s) => s.id);
    assert.deepEqual(ids, [open.id, b.id], "sessions found again after restart");
    assert.ok(second.c.sessions.get(open.id)!.endedAt, "the interrupted recording is closed");
    const full = (await second.api("GET", `/api/sessions/${b.id}`)).json() as { batches: Batch[] };
    assert.equal(full.batches.length, 1);
  } finally {
    await second.c.close();
  }

  const store = new SessionStore(":memory:");
  for (let i = 0; i < 5; i++) store.finish(store.create("", "freeze", i, null).id, 1_000 + i);
  assert.equal(store.prune(1_002, 10), 2, "too old");
  assert.equal(store.prune(0, 2), 1, "beyond the maximum number");
  assert.deepEqual(store.list().map((s) => s.endedAt), [1_004, 1_003]);
  store.close();
});

test("a kept session is never removed by retention, and still counts in the total", () => {
  const store = new SessionStore(":memory:");
  const ids = [0, 1, 2, 3].map((i) => {
    const s = store.create("", "freeze", i, null);
    store.finish(s.id, 1_000 + i);
    return s.id;
  });
  assert.equal(store.keep(ids[0]), true);
  assert.equal(store.get(ids[0])!.kept, true);
  assert.equal(store.prune(2_000, 10), 3, "too old, but kept");
  assert.deepEqual(store.list().map((s) => s.id), [ids[0]]);
  for (let i = 4; i < 7; i++) store.finish(store.create("", "freeze", i, null).id, 1_000 + i);
  assert.equal(store.prune(0, 2), 2, "beyond 2: the oldest not kept go");
  assert.deepEqual(store.list().map((s) => s.endedAt), [1_006, 1_000]);
  assert.equal(store.rename(ids[0], "before the crash"), true);
  assert.equal(store.get(ids[0])!.name, "before the crash");
  assert.equal(store.keep(999), false);
  store.close();
});

test("activity curve of a finished session, players and groups from its summary", async () => {
  const { c, post, api } = await start();
  try {
    const s = (await api("POST", "/api/sessions/record")).json() as SessionInfo;
    assert.equal(s.profile, undefined, "nothing while it runs");
    await post(batch([{ k: "connect", t: Date.now(), ns: "/", sid: "A" }, { k: "join", t: Date.now(), ns: "/", sid: "A", group: "g1" }]));
    for (let i = 0; i < 4; i++) await post(batch([move(), move(), move()]));
    await sleep(30);
    await post(batch([move()]));
    const done = (await api("POST", `/api/sessions/${s.id}/stop`)).json() as SessionInfo;
    assert.equal(done.profile!.length, 40);
    assert.ok(done.profile!.filter((v) => v > 0).length >= 2, "real times (ms since 1970): several slices with traffic");
    assert.equal(Math.max(...done.profile!), 1, "scaled to the busiest slice");
    assert.ok(done.profile!.every((v) => v >= 0 && v <= 1));
    assert.equal(done.players, 1);
    assert.equal(done.groups, 1);
  } finally {
    await c.close();
  }
});

test("page API: keep and rename a session; an export keeps it; the black box on demand", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sockpit-"));
  const { c, post, api } = await start({ dataPath: join(dir, "s.db") });
  try {
    for (let i = 0; i < 3; i++) await post(batch([move()]));
    const box = (await api("GET", "/api/blackbox")).json() as { batches: Batch[]; blackBoxMs: number };
    assert.equal(box.batches.length, 3);
    assert.ok(box.blackBoxMs > 0);
    const s = (await api("POST", "/api/sessions/freeze")).json() as SessionInfo;
    assert.equal(s.kept, false);
    const patch = (payload: Record<string, unknown>) => c.app.inject({ method: "PATCH", url: `/api/sessions/${s.id}`, payload });
    const kept = await patch({ kept: true, name: "  lag  " });
    assert.equal(kept.statusCode, 200);
    assert.equal(kept.json().kept, true);
    assert.equal(kept.json().name, "lag");
    assert.equal((await patch({ kept: false })).json().kept, false);
    assert.equal((await patch({ name: "x".repeat(121) })).statusCode, 400, "name too long");
    assert.equal((await patch({ owner: "me" })).json().name, "lag", "unknown field: dropped by the schema, nothing changes");
    assert.equal((await c.app.inject({ method: "PATCH", url: "/api/sessions/999", payload: { kept: true } })).statusCode, 404);
    const exported = await api("GET", `/api/sessions/${s.id}/export`);
    assert.equal(exported.statusCode, 200);
    assert.equal(c.sessions.get(s.id)!.kept, true, "exported: kept");
    const state = (await api("GET", "/api/state")).json() as { maxSessions: number; mcp: { enabled: boolean; token: boolean } };
    assert.equal(state.maxSessions, 10);
    assert.deepEqual(state.mcp, { enabled: true, token: false });
  } finally {
    await c.close();
  }
});

test("summary (JSON and Markdown) and export of a session for an AI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sockpit-"));
  const { c, post, api } = await start({ dataPath: join(dir, "s.db") });
  try {
    const s = (await api("POST", "/api/sessions/record?name=" + encodeURIComponent("lag at 2 pm"))).json() as SessionInfo;
    await post(batch([move(), move(), { k: "trigger", t: Date.now(), source: "game", reason: "inconsistent score" }]));
    await api("POST", `/api/sessions/${s.id}/stop`);
    const sum = (await api("GET", `/api/sessions/${s.id}/summary`)).json() as { events: Record<string, number>; triggers: unknown[] };
    assert.equal(sum.events.in, 2);
    const md = await api("GET", `/api/sessions/${s.id}/summary?format=md`);
    assert.match(md.headers["content-type"] as string, /text\/markdown/);
    assert.match(md.body, /# Session Sockpit/);
    assert.match(md.body, /inconsistent score/);

    const res = await api("GET", `/api/sessions/${s.id}/export`);
    assert.equal(res.statusCode, 200);
    assert.match(res.headers["content-disposition"] as string, /attachment; filename="sockpit-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-lag-at-2-pm\.db"/);
    const file = join(dir, "export.db");
    writeFileSync(file, res.rawPayload);
    const x = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal((x.prepare("SELECT name FROM last_session").get() as { name: string }).name, "lag at 2 pm");
      assert.equal((x.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n, 3);
    } finally {
      x.close();
    }
    assert.equal((await api("GET", "/api/sessions/999/export")).statusCode, 404);
  } finally {
    await c.close();
  }
});

test("recording without an open page: the collector still asks the module for detail", async () => {
  const { c, post, api } = await start();
  try {
    assert.equal((await post(batch())).json().detail, undefined, "nobody watching: idle");
    const s = (await api("POST", "/api/sessions/record")).json() as SessionInfo;
    assert.equal((await post(batch())).json().detail, true);
    await api("POST", `/api/sessions/${s.id}/stop`);
    assert.equal((await post(batch())).json().detail, undefined, "back to idle on stop");
  } finally {
    await c.close();
  }
});

test("bounded number of sessions (10 by default): the oldest goes as soon as a new one ends", async () => {
  const { c, post, api } = await start({ maxSessions: 2 });
  try {
    await post(batch([move()]));
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) ids.push(((await api("POST", "/api/sessions/freeze")).json() as SessionInfo).id);
    assert.deepEqual(c.sessions.list().map((s) => s.id), [ids[2], ids[1]]);
  } finally {
    await c.close();
  }
});

test("recording weight: estimated size per session, file size, announced to the page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sockpit-weight-"));
  const store = new SessionStore(join(dir, "s.db"), 0);
  try {
    const t = Date.now();
    const many = store.create("big", "manual", t, null);
    const few = store.create("small", "manual", t, null);
    const ev = (i: number): ObsEvent => ({ k: "in", t: t + i, ns: "/", sid: `s${i % 50}`, ev: "move", bytes: 10 });
    for (let b = 0; b < 40; b++) store.append(many.id, batch(Array.from({ length: 250 }, (_, i) => ev(b * 250 + i))), t + b);
    store.append(few.id, batch(Array.from({ length: 1_000 }, (_, i) => ev(i))), t);
    store.finish(many.id, t + 20_000);
    store.finish(few.id, t + 20_000);
    const [p, g] = store.list();
    assert.equal(g.name, "big");
    assert.ok(g.bytes > 100_000, `big: ${g.bytes} bytes`);
    // 10,000 events versus 1,000: ten times heavier.
    assert.ok(Math.abs(g.bytes / p.bytes - 10) < 0.01, `${g.bytes} / ${p.bytes}`);
    const s = store.storage();
    assert.ok(g.bytes + p.bytes <= s.fileBytes, "sessions fit in the file");
    assert.equal(store.get(g.id)!.bytes, g.bytes);
    // Deleting frees space in the file (reused), without shrinking it.
    store.delete(g.id);
    assert.ok(store.storage().freeBytes > 0);
    assert.ok(store.list()[0].bytes < g.bytes);
  } finally {
    store.db.close();
  }

  const { c, post, api } = await start();
  try {
    const st = (await api("GET", "/api/storage")).json() as { fileBytes: number; freeBytes: number };
    assert.ok(st.fileBytes > 0);
    await post(batch([move(), move()]));
    const s = (await api("POST", "/api/sessions/freeze")).json() as SessionInfo;
    assert.ok(s.bytes > 0, "size in the reply");
    assert.ok(((await api("GET", "/api/sessions")).json() as SessionInfo[])[0].bytes > 0);
  } finally {
    await c.close();
  }
});

test("a recording that starts asks the module for a snapshot (group state from the start)", async () => {
  const { c, post, api } = await start();
  try {
    await post(batch([move()]));
    assert.equal((await post(batch([move()]))).json().snapshot, undefined);
    await api("POST", "/api/sessions/record");
    assert.equal((await post(batch([move()]))).json().snapshot, true, "requested with the next batch");
    assert.equal((await post(batch([move()]))).json().snapshot, undefined, "only once");
  } finally {
    await c.close();
  }
});
