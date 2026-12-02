/**
 * Sockpit — event format v1 (frozen on November 30, 2026), described with TypeBox.
 *
 * Single source for the contract between the module (agent), the collector and the page:
 * - the schemas (`BatchSchema`, `CollectorReplySchema`…) are JSON Schema, validated by the
 *   collector (Fastify) and by the tests;
 * - the TypeScript types (`Batch`, `ObsEvent`…) are inferred from them. The module imports **only the
 *   types** (`import type`): no runtime dependency.
 *
 * The format only changes by adding optional fields; any other change requires a format v2.
 *
 * Common to any WebSocket: each "source" (Socket.IO today, ws, uWebSockets.js,
 * Colyseus later) maps its concepts to this format:
 * - space (`ns`): Socket.IO namespace, path of a ws server… ("/" if there is only one);
 * - client (`sid`): one connection (one player);
 * - group: Socket.IO room, uWebSockets.js topic, Colyseus room… Names anonymized by default.
 *
 * Never the message content: only the name, source, destination and size.
 */

import Type, { type Static } from "typebox";

/** Format version. */
export const FORMAT_VERSION = 1;

/* ---------- Limits (the collector checks them; the module respects them) ---------- */

/** Maximum length of an event name (it comes from the client). */
export const MAX_EV_LENGTH = 100;
/** Maximum length of a trigger reason. */
export const MAX_REASON_LENGTH = 200;
/** Maximum number of event types per counter window (plus "(other)" per direction). */
export const MAX_TYPES = 200;

const Ms = Type.Number({ description: "time, in milliseconds since the Unix epoch" });
const Ns = Type.String({ description: "space: Socket.IO namespace, server path…" });
const Sid = Type.String({ description: "client: connection id" });
const Ev = Type.String({ maxLength: MAX_EV_LENGTH, description: "event name (absent if the source has none)" });
const Bytes = Type.Number({ minimum: 0, description: "estimated message size (approximation of the JSON size)" });
const Cause = Type.Integer({ minimum: 0, description: "`id` of the incoming message whose handling produced this send" });

/* ---------- Events ---------- */

export const ConnectSchema = Type.Object({
  k: Type.Literal("connect"), t: Ms, ns: Ns, sid: Sid,
  label: Type.Optional(Type.String({ description: "readable name, optional and disabled by default" })),
}, { description: "a client connects" });

export const DisconnectSchema = Type.Object({
  k: Type.Literal("disconnect"), t: Ms, ns: Ns, sid: Sid,
  reason: Type.String({ description: "reason given by the source" }),
  unsent: Type.Optional(Type.Integer({ minimum: 1, description: "packets left in its send queue, never written to the network" })),
}, { description: "a client leaves" });

export const JoinSchema = Type.Object({
  k: Type.Literal("join"), t: Ms, ns: Ns, sid: Sid, group: Type.String(), cause: Type.Optional(Cause),
}, { description: "a client joins a group" });

export const LeaveSchema = Type.Object({
  k: Type.Literal("leave"), t: Ms, ns: Ns, sid: Sid, group: Type.String(), cause: Type.Optional(Cause),
}, { description: "a client leaves a group" });

export const InSchema = Type.Object({
  k: Type.Literal("in"), t: Ms, ns: Ns, sid: Sid, ev: Type.Optional(Ev), bytes: Bytes,
  id: Type.Optional(Type.Integer({ minimum: 0, description: "message number at this agent, referenced by `cause` (absent if the cause → effect link is cut)" })),
}, { description: "client → server" });

export const OutSchema = Type.Object({
  k: Type.Literal("out"), t: Ms, ns: Ns, sid: Sid, ev: Type.Optional(Ev), bytes: Bytes, cause: Type.Optional(Cause),
}, { description: "server → a single client" });

export const BcastSchema = Type.Object({
  k: Type.Literal("bcast"), t: Ms, ns: Ns,
  from: Type.String({ description: "sending client (when the source can infer it) or \"server\"" }),
  groups: Type.Array(Type.String(), { description: "target groups; empty = the whole space. A `sid` here designates a single client." }),
  except: Type.Array(Type.String(), { description: "excluded groups or clients" }),
  ev: Type.Optional(Ev), bytes: Bytes,
  n: Type.Integer({ minimum: 0, description: "number of recipients on this server" }),
  cause: Type.Optional(Cause),
}, { description: "server → one or more groups, or the whole space" });

export const WireSchema = Type.Object({
  k: Type.Literal("wire"), t: Ms, ns: Ns, sid: Sid,
  packets: Type.Integer({ minimum: 0, description: "packets in the batch, ping and pong included" }),
  waitMs: Type.Number({ minimum: 0, description: "wait between queuing and writing" }),
}, { description: "written to the network after a wait (slow client, saturated network); without this event, a send is written immediately" });

export const TriggerSourceSchema = Type.Union([
  Type.Literal("error"), Type.Literal("rejection"), Type.Literal("game"), Type.Literal("anomaly"), Type.Literal("collector"),
], { description: "error: uncaught exception; rejection: unhandled promise rejection; game: call from the game; anomaly: network anomaly; collector: UI button, HTTP API" });

export const TriggerSchema = Type.Object({
  k: Type.Literal("trigger"), t: Ms, source: TriggerSourceSchema,
  reason: Type.String({ maxLength: MAX_REASON_LENGTH, description: "for an error: `Name: message`, never the stack" }),
  count: Type.Optional(Type.Integer({ minimum: 1, description: "identical triggers this event stands for (repeats grouped by the module, same fingerprint); absent = 1" })),
}, { description: "recording trigger: the events before it are the last seconds kept in memory" });

export const ObsEventSchema = Type.Union([
  ConnectSchema, DisconnectSchema, JoinSchema, LeaveSchema, InSchema, OutSchema, BcastSchema, WireSchema, TriggerSchema,
]);

/* ---------- Snapshot, counters, batch, reply ---------- */

export const SnapshotSchema = Type.Object({
  t: Ms,
  namespaces: Type.Record(Type.String(), Type.Object({
    sockets: Type.Array(Type.Object({ sid: Sid, label: Type.Optional(Type.String()), groups: Type.Array(Type.String()) })),
  })),
}, { description: "full state: connected clients and their groups, per space (detail mode only)" });

export const ShedSchema = Type.Union([Type.Literal("cause"), Type.Literal("wire")], {
  description: "feature cut by the cost ceiling: network writes, then the cause → effect link",
});

export const TypeCounterSchema = Type.Object({
  dir: Type.Union([Type.Literal("in"), Type.Literal("out"), Type.Literal("bcast")]),
  ev: Type.String({ description: "name; \"(unnamed)\" if the source has none, \"(other)\" beyond the type ceiling" }),
  n: Type.Integer({ minimum: 0 }),
  bytes: Type.Number({ minimum: 0 }),
  deliveries: Type.Integer({ minimum: 0, description: "1 per direct send, n recipients per broadcast, 0 for an incoming message" }),
});

export const CountersSchema = Type.Object({
  from: Ms,
  to: Ms,
  players: Type.Integer({ minimum: 0 }),
  groups: Type.Integer({ minimum: 0 }),
  types: Type.Array(TypeCounterSchema, { maxItems: 3 * (MAX_TYPES + 1) }),
  wire: Type.Optional(Type.Object({
    delayed: Type.Integer({ minimum: 0 }), maxWaitMs: Type.Number({ minimum: 0 }), unsent: Type.Integer({ minimum: 0 }),
  })),
  load: Type.Optional(Type.Object({
    cpu: Type.Number({ minimum: 0, description: "module cost estimated by itself, in % of one core" }),
    shed: Type.Optional(Type.Array(ShedSchema)),
  })),
}, { description: "aggregated counters, about once per second, idle and in detail mode" });

export const AgentModeSchema = Type.Union([Type.Literal("watch"), Type.Literal("detail")]);

export const AgentInfoSchema = Type.Object({
  id: Type.String(),
  host: Type.String(),
  pid: Type.Integer(),
  lib: Type.String({ description: "source: \"socket.io\" today; \"ws\"… later" }),
});

export const BatchSchema = Type.Object({
  v: Type.Literal(1),
  agent: AgentInfoSchema,
  seq: Type.Integer({ minimum: 0 }),
  t: Ms,
  mode: AgentModeSchema,
  dropped: Type.Integer({ minimum: 0, description: "events lost since the previous batch" }),
  events: Type.Array(ObsEventSchema),
  snapshot: Type.Optional(SnapshotSchema),
  counters: Type.Optional(CountersSchema),
}, { description: "batch sent by the module to the collector (POST JSON)" });

export const CollectorReplySchema = Type.Object({
  snapshot: Type.Optional(Type.Boolean()),
  detail: Type.Optional(Type.Boolean()),
  trigger: Type.Optional(Type.String({ maxLength: MAX_REASON_LENGTH })),
}, { description: "collector reply to a batch; any reply without `detail: true` puts the module back to idle" });

/* ---------- Grouping repeated triggers ---------- */

/**
 * Fingerprint of a trigger: two triggers with the same fingerprint are "the same error"
 * (grouped: the first one is recorded, the next ones are counted). Source, then the reason
 * with every word that contains a digit replaced by `#` (ids, sizes, counts, addresses…):
 * `disconnection burst: 23 in 5 s` and `disconnection burst: 41 in 5 s` are the same anomaly.
 *
 * The module has its own copy (it imports nothing at runtime from this package): the
 * tests check that both give the same result.
 */
export function triggerFingerprint(source: string, reason: string): string {
  return `${source}|${reason.replace(/[\w-]*\d[\w-]*/g, "#")}`;
}

/* ---------- Inferred types ---------- */

export type ObsEvent = Static<typeof ObsEventSchema>;
export type ObsEventKind = ObsEvent["k"];
export type TriggerSource = Static<typeof TriggerSourceSchema>;
export type Snapshot = Static<typeof SnapshotSchema>;
export type Shed = Static<typeof ShedSchema>;
export type TypeCounter = Static<typeof TypeCounterSchema>;
export type Counters = Static<typeof CountersSchema>;
export type AgentMode = Static<typeof AgentModeSchema>;
export type AgentInfo = Static<typeof AgentInfoSchema>;
export type Batch = Static<typeof BatchSchema>;
export type CollectorReply = Static<typeof CollectorReplySchema>;
