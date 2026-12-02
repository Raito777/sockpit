/** Format v1 schema: a conforming batch passes, deviations are rejected. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Check, Errors } from "typebox/value";
import { BatchSchema, CollectorReplySchema, MAX_EV_LENGTH, ObsEventSchema, type Batch, triggerFingerprint } from "../src/index.js";

const batch: Batch = {
  v: 1,
  agent: { id: "machine:1", host: "machine", pid: 1, lib: "socket.io" },
  seq: 0, t: 1_000, mode: "detail", dropped: 0,
  events: [
    { k: "connect", t: 1, ns: "/", sid: "A", label: "Alice" },
    { k: "join", t: 2, ns: "/", sid: "A", group: "g-0123456789ab" },
    { k: "in", t: 3, ns: "/", sid: "A", ev: "move", bytes: 20, id: 1 },
    { k: "bcast", t: 4, ns: "/", from: "A", groups: ["g-0123456789ab"], except: ["A"], ev: "state", bytes: 30, n: 3, cause: 1 },
    { k: "out", t: 5, ns: "/", sid: "A", bytes: 10 },
    { k: "wire", t: 6, ns: "/", sid: "A", packets: 4, waitMs: 120 },
    { k: "trigger", t: 7, source: "error", reason: "TypeError: x is undefined" },
    { k: "disconnect", t: 8, ns: "/", sid: "A", reason: "transport close", unsent: 2 },
  ],
  snapshot: { t: 1, namespaces: { "/": { sockets: [{ sid: "A", groups: ["g-0123456789ab"] }] } } },
  counters: {
    from: 0, to: 1_000, players: 1, groups: 1,
    types: [{ dir: "in", ev: "move", n: 1, bytes: 20, deliveries: 0 }],
    wire: { delayed: 1, maxWaitMs: 120, unsent: 2 },
    load: { cpu: 3.2, shed: ["cause"] },
  },
};

test("a batch conforming to format v1 passes", () => {
  assert.ok(Check(BatchSchema, batch), JSON.stringify([...Errors(BatchSchema, batch)].slice(0, 3)));
  assert.ok(Check(BatchSchema, { ...batch, events: [], snapshot: undefined, counters: undefined }));
});

test("deviations rejected: version, unknown kind, missing field, name too long, unknown reason", () => {
  assert.equal(Check(BatchSchema, { ...batch, v: 2 }), false);
  assert.equal(Check(ObsEventSchema, { k: "teleport", t: 1, ns: "/" }), false);
  assert.equal(Check(ObsEventSchema, { k: "in", t: 1, ns: "/", sid: "A" }), false, "bytes required");
  assert.equal(Check(ObsEventSchema, { k: "in", t: 1, ns: "/", sid: "A", bytes: 1, ev: "x".repeat(MAX_EV_LENGTH + 1) }), false);
  assert.equal(Check(ObsEventSchema, { k: "trigger", t: 1, source: "moon", reason: "" }), false);
  assert.equal(Check(BatchSchema, { ...batch, counters: { ...batch.counters!, load: { cpu: 1, shed: ["size"] } } }), false);
});

test("unknown fields tolerated (the format evolves by adding optional fields)", () => {
  assert.ok(Check(BatchSchema, { ...batch, extra: 1, events: [{ k: "out", t: 1, ns: "/", sid: "A", bytes: 1, nouveau: true }] }));
});

test("collector reply", () => {
  assert.ok(Check(CollectorReplySchema, { detail: true, snapshot: true, trigger: "button" }));
  assert.ok(Check(CollectorReplySchema, {}));
  assert.equal(Check(CollectorReplySchema, { detail: "yes" }), false);
});

test("a trigger may stand for several identical triggers (count ≥ 1)", () => {
  assert.ok(Check(ObsEventSchema, { k: "trigger", t: 1, source: "error", reason: "x", count: 347 }));
  assert.equal(Check(ObsEventSchema, { k: "trigger", t: 1, source: "error", reason: "x", count: 0 }), false);
  assert.equal(Check(ObsEventSchema, { k: "trigger", t: 1, source: "error", reason: "x", count: 1.5 }), false);
});

test("fingerprint: same source and same reason up to numbers and ids", () => {
  const fp = triggerFingerprint;
  assert.equal(fp("anomaly", "disconnection burst: 23 in 5 s (transport close)"), fp("anomaly", "disconnection burst: 41 in 5 s (transport close)"));
  assert.equal(fp("error", "Error: player Xa3_kd9Qz not found in room 12"), fp("error", "Error: player p0-77 not found in room 3"));
  assert.equal(fp("error", "Error: connect ECONNREFUSED 127.0.0.1:6379"), "error|Error: connect ECONNREFUSED #.#.#.#:#");
  assert.notEqual(fp("error", "TypeError: x is undefined"), fp("rejection", "TypeError: x is undefined"));
  assert.notEqual(fp("error", "TypeError: x is undefined"), fp("error", "TypeError: y is undefined"));
});
