/**
 * Recordings of the online demo (scripts/demo-data.ts): made by this collector, valid in format v1,
 * telling the story the demo page tells, the same on every build.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Check, Errors } from "typebox/value";
import { BatchSchema, type Batch } from "@sockpit/protocol";
import { BURST_OCCURRENCES, checkDemoData, generateDemoData } from "../../../scripts/demo-data.js";

test("demo recordings: format v1, the crash story, the burst counted, deterministic", async () => {
  const data = await generateDemoData();
  checkDemoData(data);
  const { files, ids } = data;
  for (const id of Object.values(ids)) {
    const { batches } = JSON.parse(files.get(`session-${id}.json`)!) as { batches: Batch[] };
    assert.ok(batches.length > 100);
    for (const b of batches) assert.ok(Check(BatchSchema, b), JSON.stringify([...Errors(BatchSchema, b)].slice(0, 2)));
    assert.match(files.get(`summary-${id}.md`)!, /^# Session Sockpit/);
  }
  const sessions = JSON.parse(files.get("sessions.json")!) as { id: number; kind: string; occurrences?: number; name: string }[];
  assert.deepEqual(sessions.map((s) => s.kind).sort(), ["freeze", "trigger", "trigger"]);
  assert.equal(sessions.find((s) => s.id === ids.burst)!.occurrences, BURST_OCCURRENCES);
  assert.ok(sessions.find((s) => s.id === ids.freeze)!.name);
  // the newest is the crash (featured), about 12 minutes before the demo's "now"
  const meta = JSON.parse(files.get("demo.json")!) as { now: number };
  const crash = JSON.parse(files.get(`session-${ids.crash}.json`)!) as { session: { endedAt: number } };
  const ago = meta.now - crash.session.endedAt;
  assert.ok(ago >= 12 * 60_000 && ago < 12 * 60_000 + 2_000, String(ago));

  const again = await generateDemoData();
  assert.deepEqual([...again.files.keys()], [...files.keys()]);
  for (const [name, text] of files) if (name !== "storage.json") assert.equal(again.files.get(name), text, name);
});
