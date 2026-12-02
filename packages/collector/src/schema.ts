/**
 * Schema of the sessions SQLite file (version 3: `trigger_groups`, `events.occurrences`).
 *
 * The file must be shareable as is with a person or an AI: it describes itself
 * (`sockpit_readme`, `sockpit_columns`, `meta`), and its events are stored one row per
 * event, with indexes (`events`). Module batches are not kept as is: replay
 * in the page rebuilds them (`SessionStore.replay`). `batches` only keeps one row per received batch.
 */

import { BcastSchema, DisconnectSchema, FORMAT_VERSION, InSchema, OutSchema, TriggerSchema, WireSchema } from "@sockpit/protocol";

export const SCHEMA_VERSION = 4;

/** ISO time (UTC) of a column in milliseconds. */
const iso = (col: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${col} / 1000.0, 'unixepoch')`;

/** Tables and indexes; `IF NOT EXISTS` everywhere: applied on every open. */
export const DDL = `
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  reason TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  until INTEGER,
  batches INTEGER NOT NULL DEFAULT 0,
  events INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS batches (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  agent TEXT NOT NULL,
  seq INTEGER NOT NULL,
  events INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS batches_by_session ON batches(session_id, at);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  t INTEGER NOT NULL,
  time TEXT GENERATED ALWAYS AS (${iso("t")}) VIRTUAL,
  agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  ns TEXT,
  sid TEXT,
  ev TEXT,
  bytes INTEGER,
  msg_id INTEGER,
  cause INTEGER,
  sender TEXT,
  targets TEXT,
  excluded TEXT,
  recipients INTEGER,
  group_name TEXT,
  wait_ms REAL,
  packets INTEGER,
  unsent INTEGER,
  reason TEXT,
  trigger_source TEXT,
  label TEXT
);
CREATE INDEX IF NOT EXISTS events_by_time ON events(session_id, t);
CREATE INDEX IF NOT EXISTS events_by_client ON events(session_id, sid, t) WHERE sid IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_by_msg ON events(session_id, agent, msg_id) WHERE msg_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_by_cause ON events(session_id, agent, cause) WHERE cause IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_by_kind ON events(session_id, kind, t);

CREATE TABLE IF NOT EXISTS counters (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  t_from INTEGER NOT NULL,
  t_to INTEGER NOT NULL,
  dir TEXT NOT NULL,
  ev TEXT NOT NULL,
  n INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  deliveries INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS counters_by_time ON counters(session_id, t_from);

CREATE TABLE IF NOT EXISTS agent_windows (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  t_from INTEGER NOT NULL,
  t_to INTEGER NOT NULL,
  mode TEXT NOT NULL,
  players INTEGER NOT NULL,
  groups INTEGER NOT NULL,
  cpu REAL,
  shed TEXT,
  wire_delayed INTEGER,
  wire_max_wait_ms REAL,
  wire_unsent INTEGER
);
CREATE INDEX IF NOT EXISTS agent_windows_by_time ON agent_windows(session_id, t_from);

CREATE TABLE IF NOT EXISTS session_agents (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  host TEXT NOT NULL,
  pid INTEGER NOT NULL,
  lib TEXT NOT NULL,
  first_t INTEGER NOT NULL,
  last_t INTEGER NOT NULL,
  batches INTEGER NOT NULL DEFAULT 0,
  events INTEGER NOT NULL DEFAULT 0,
  dropped INTEGER NOT NULL DEFAULT 0,
  watch_batches INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, agent)
);

CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  t INTEGER NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS snapshots_by_time ON snapshots(session_id, t);

CREATE TABLE IF NOT EXISTS clients (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  ns TEXT NOT NULL,
  sid TEXT NOT NULL,
  label TEXT,
  connected_at INTEGER,
  disconnected_at INTEGER,
  disconnect_reason TEXT,
  unsent INTEGER,
  first_seen INTEGER,
  last_seen INTEGER,
  messages_in INTEGER NOT NULL DEFAULT 0,
  bytes_in INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, agent, ns, sid)
);
CREATE INDEX IF NOT EXISTS clients_by_label ON clients(session_id, label) WHERE label IS NOT NULL;

CREATE TABLE IF NOT EXISTS memberships (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  ns TEXT NOT NULL,
  sid TEXT NOT NULL,
  group_name TEXT NOT NULL,
  from_t INTEGER NOT NULL,
  from_exact INTEGER NOT NULL,
  to_t INTEGER,
  to_exact INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memberships_by_group ON memberships(session_id, agent, ns, group_name, from_t);
CREATE INDEX IF NOT EXISTS memberships_by_client ON memberships(session_id, sid, from_t);

CREATE TABLE IF NOT EXISTS trigger_groups (
  fingerprint TEXT NOT NULL,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  reason TEXT NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  occurrences INTEGER NOT NULL,
  PRIMARY KEY (fingerprint, session_id)
);
CREATE INDEX IF NOT EXISTS trigger_groups_by_last ON trigger_groups(fingerprint, last_at);
CREATE INDEX IF NOT EXISTS trigger_groups_by_session ON trigger_groups(session_id);

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sockpit_readme (text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sockpit_columns (
  table_name TEXT NOT NULL,
  column_name TEXT NOT NULL,
  description TEXT NOT NULL,
  unit TEXT,
  PRIMARY KEY (table_name, column_name)
);
`;

/** Indexes from the step 8 work-in-progress versions, replaced (costly to write). */
export const DROPPED_INDEXES = ["events_by_type", "events_membership"];

/** Columns added to `sessions` and `batches` in version 2 (added if missing). */
export const ADDED_COLUMNS: { table: string; column: string; ddl: string }[] = [
  { table: "sessions", column: "origin", ddl: "origin TEXT NOT NULL DEFAULT 'user'" },
  { table: "sessions", column: "summary", ddl: "summary TEXT" },
  { table: "sessions", column: "indexed", ddl: "indexed INTEGER NOT NULL DEFAULT 1" },
  { table: "sessions", column: "indexed_upto", ddl: "indexed_upto INTEGER NOT NULL DEFAULT 0" },
  { table: "sessions", column: "derived", ddl: "derived INTEGER NOT NULL DEFAULT 0" },
  { table: "sessions", column: "started", ddl: `started TEXT GENERATED ALWAYS AS (${iso("started_at")}) VIRTUAL` },
  { table: "sessions", column: "ended", ddl: `ended TEXT GENERATED ALWAYS AS (CASE WHEN ended_at IS NULL THEN NULL ELSE ${iso("ended_at")} END) VIRTUAL` },
  { table: "batches", column: "mode", ddl: "mode TEXT" },
  { table: "batches", column: "dropped", ddl: "dropped INTEGER" },
  // Version 3: a trigger row may stand for several identical triggers (stored in `recipients`).
  { table: "events", column: "occurrences", ddl: "occurrences INTEGER GENERATED ALWAYS AS (CASE WHEN kind = 'trigger' THEN coalesce(recipients, 1) END) VIRTUAL" },
  // Version 4: a kept session is never removed by retention; activity curve for the page's list.
  { table: "sessions", column: "kept", ddl: "kept INTEGER NOT NULL DEFAULT 0" },
  { table: "sessions", column: "profile", ddl: "profile TEXT" },
];

/** Views: recreated on every open (they hold nothing). */
export const VIEWS = `
DROP VIEW IF EXISTS session_overview;
CREATE VIEW session_overview AS
SELECT id, name, kind, origin, reason, started, ended,
  round((coalesce(ended_at, (SELECT max(t) FROM events e WHERE e.session_id = s.id), started_at) - started_at) / 1000.0, 1) AS duration_s,
  ended_at IS NULL AS recording,
  events,
  json_extract(summary, '$.clients') AS clients,
  json_extract(summary, '$.groups') AS groups,
  json_extract(summary, '$.headline') AS headline,
  (SELECT sum(occurrences) FROM trigger_groups g WHERE g.session_id = s.id) AS trigger_occurrences,
  (SELECT max(last_at) FROM trigger_groups g WHERE g.session_id = s.id) AS last_trigger_at
FROM sessions s;

DROP VIEW IF EXISTS last_session;
CREATE VIEW last_session AS SELECT * FROM session_overview ORDER BY id DESC LIMIT 1;

DROP VIEW IF EXISTS last_session_events;
CREATE VIEW last_session_events AS SELECT * FROM events WHERE session_id = (SELECT id FROM last_session);

DROP VIEW IF EXISTS deliveries;
CREATE VIEW deliveries AS
SELECT e.session_id, e.id AS event_id, e.t, e.time, e.agent, e.ns, e.sid AS recipient, e.ev, e.bytes, e.cause, 'direct' AS via
FROM events e WHERE e.kind = 'out'
UNION
SELECT e.session_id, e.id, e.t, e.time, e.agent, e.ns, m.sid, e.ev, e.bytes, e.cause, 'group'
FROM events e, json_each(e.targets) g
JOIN memberships m ON m.session_id = e.session_id AND m.agent = e.agent AND m.ns = e.ns AND m.group_name = g.value
  AND m.from_t <= e.t AND (m.to_t IS NULL OR m.to_t > e.t)
WHERE e.kind = 'bcast' AND NOT EXISTS (
  SELECT 1 FROM json_each(e.excluded) x WHERE x.value = m.sid OR EXISTS (
    SELECT 1 FROM memberships m2 WHERE m2.session_id = e.session_id AND m2.agent = e.agent AND m2.ns = e.ns
      AND m2.sid = m.sid AND m2.group_name = x.value AND m2.from_t <= e.t AND (m2.to_t IS NULL OR m2.to_t > e.t)))
UNION
SELECT e.session_id, e.id, e.t, e.time, e.agent, e.ns, c.sid, e.ev, e.bytes, e.cause, 'all'
FROM events e JOIN clients c ON c.session_id = e.session_id AND c.agent = e.agent AND c.ns = e.ns
  AND (c.connected_at IS NULL OR c.connected_at <= e.t) AND (c.disconnected_at IS NULL OR c.disconnected_at > e.t)
WHERE e.kind = 'bcast' AND json_array_length(e.targets) = 0 AND NOT EXISTS (
  SELECT 1 FROM json_each(e.excluded) x WHERE x.value = c.sid OR EXISTS (
    SELECT 1 FROM memberships m2 WHERE m2.session_id = e.session_id AND m2.agent = e.agent AND m2.ns = e.ns
      AND m2.sid = c.sid AND m2.group_name = x.value AND m2.from_t <= e.t AND (m2.to_t IS NULL OR m2.to_t > e.t)));
`;

/** Text read by whoever opens the file (person or AI). Markdown. */
export const README = `# Sockpit recordings file

Sockpit records the WebSocket / Socket.IO traffic of a server (usually a game): who sends which
message, to whom, when, and how big. **Never the message content.** Player identifiers are
anonymous; group (room) names are replaced by a fingerprint, unless the game asked for clear names.

## Where to start

1. \`SELECT * FROM last_session;\` — the last recorded session (the most recent). It is almost
   always the one you want to analyze.
2. \`SELECT summary FROM sessions WHERE id = (SELECT id FROM last_session);\` — a precomputed summary
   (JSON): duration, players, groups, heaviest types, top senders and recipients,
   triggers, players who left all their groups, anomalies, and plain-text \`notes\` (read these first).
3. \`SELECT * FROM session_overview ORDER BY id DESC;\` — all sessions, one row each.
4. \`SELECT table_name, column_name, description FROM sockpit_columns;\` — the meaning of each column.

## Concepts

- **Session**: a recorded moment. \`kind\` says how: \`freeze\` (the last minutes were frozen),
  \`manual\` (recording started then stopped), \`trigger\` (automatic: game error, call from the game,
  network anomaly, button; \`reason\` gives the reason, 30 s before and 30 s after). \`origin\` says who
  started it: \`user\` (page or API), \`trigger\` (the module in the game), \`mcp\` (an AI).
- **Agent**: the Sockpit module in a server process (\`agent\` = \`host:pid\`).
- **Space** (\`ns\`): Socket.IO namespace. **Client** (\`sid\`): one connection (one player).
  \`label\`: readable name, only if the game enabled it.
- **Group** (\`group_name\`, \`targets\`): Socket.IO room (or equivalent).
- **Event kinds** (\`events.kind\`): \`connect\`, \`disconnect\`, \`join\` / \`leave\` (joining and leaving
  a group), \`in\` (client → server), \`out\` (server → one client), \`bcast\` (server → groups or
  the whole space; \`recipients\` = number of actual recipients), \`wire\` (delayed network write:
  slow client or saturated network), \`trigger\` (a recording trigger).
- **Cause → effect**: an incoming message (\`in\`) has a number \`msg_id\`; the sends and group
  changes made while handling it carry \`cause = msg_id\` (same \`agent\`).
- Times: \`t\` in milliseconds since 1970 (UTC); \`time\`, \`started\`, \`ended\` as ISO UTC text.
  Reader's local time: \`datetime(t / 1000, 'unixepoch', 'localtime')\`.

## What is not exact

- \`deliveries\` (who received what) is **rebuilt** from group memberships
  (\`memberships\`). A membership whose start or end was not seen has \`from_exact = 0\` or
  \`to_exact = 0\`: it is inferred from a snapshot or from the start of the session.
- \`bytes\` is an estimate of the JSON size, not the exact size on the network.
- "Received" means "written to the network by the server". The server doesn't know whether the client read the
  message. A delayed write that eventually happens yields a \`wire\` event; a write **blocked until the
  client leaves** does not: it only shows up on disconnect (\`disconnect.unsent\`,
  \`clients.unsent\`: packets left in the send queue, i.e. the last sends to that client).
- \`bcast.sender\` is inferred: a broadcast that excludes a single client is attributed to that client
  (\`socket.to(room)\` excludes the sender). If that broadcast has no \`cause\` (it doesn't reply to
  a message from that client), it is more likely an explicit exclusion (\`except\`) made by the server.
- **Repeated triggers are grouped, not recorded again**: the same trigger (same source, same reason
  once every word with a digit is replaced by \`#\`) is only recorded the first time; its later
  occurrences are counted in \`trigger_groups\` (\`occurrences\`, \`first_at\`, \`last_at\`), attached to the
  session that recorded it, as long as that session exists and the error came back within 24 hours
  (collector setting). Inside a session, a \`trigger\` row may stand for several identical triggers
  grouped by the module (\`events.occurrences\`). So \`count(*)\` of trigger rows is not the number of errors:
  use \`sum(occurrences)\`, and \`trigger_groups\` for what happened after the session.
- Sessions may overlap (a trigger during a recording, for example): their
  events are then duplicated, each in its own session. \`summary.overlapping_sessions\` lists them.
- Anonymized group names: the "room 3" of an error message cannot be traced back.
- While idle (\`batches.mode = 'watch'\`), the module only sends counters (\`counters\`): no per-message
  detail for those periods. \`batches.dropped\` > 0: events lost by the module.
- \`agent_windows.shed\`: features cut by the module's cost ceiling (\`wire\` = network writes
  not tracked, \`cause\` = cause → effect link missing) during that window.

## Example queries

\`\`\`sql
-- Events of the last session, in order
SELECT time, kind, sid, ev, bytes, targets, recipients FROM last_session_events ORDER BY t LIMIT 200;

-- Everything a player sent and received in the last session
SELECT time, kind, ev, bytes FROM events WHERE session_id = (SELECT id FROM last_session) AND sid = 'ID' ORDER BY t;
SELECT time, ev, via FROM deliveries WHERE session_id = (SELECT id FROM last_session) AND recipient = 'ID' ORDER BY t;

-- A player's groups, with join and leave times
SELECT group_name, from_t, from_exact, to_t, to_exact FROM memberships
WHERE session_id = (SELECT id FROM last_session) AND sid = 'ID' ORDER BY from_t;

-- What an incoming message caused (cause → effect)
SELECT e.time, e.kind, e.ev, e.sid, e.targets FROM events e JOIN events c
  ON c.session_id = e.session_id AND c.agent = e.agent AND c.msg_id = e.cause
WHERE c.id = 123;

-- Bandwidth by type (delivered bytes: a broadcast counts once per recipient)
SELECT dir, ev, sum(n) AS messages, sum(bytes) AS bytes, sum(deliveries) AS deliveries FROM counters
WHERE session_id = (SELECT id FROM last_session) GROUP BY dir, ev ORDER BY bytes DESC;

-- Triggers and anomalies (occurrences: identical triggers grouped in this row)
SELECT time, trigger_source, reason, occurrences FROM events WHERE session_id = (SELECT id FROM last_session) AND kind = 'trigger';
-- How many times each recorded error happened in all, including after its session
SELECT session_id, source, reason, occurrences, datetime(first_at / 1000, 'unixepoch') AS first, datetime(last_at / 1000, 'unixepoch') AS last
FROM trigger_groups ORDER BY occurrences DESC;
SELECT time, sid, wait_ms, packets FROM events WHERE session_id = (SELECT id FROM last_session) AND kind = 'wire' ORDER BY wait_ms DESC;
\`\`\`

## Tables

\`sessions\`, \`events\` (one row per event), \`deliveries\` (view: rebuilt recipients),
\`memberships\` (who was in which group, when), \`clients\` (one player per row: connection,
disconnection, name), \`counters\` (messages and bytes per type and per second, idle included),
\`agent_windows\` (per second: players, groups, module cost, delayed writes), \`trigger_groups\`
(each recorded error and how many times it happened), \`snapshots\`
(full states: players and groups), \`session_agents\`, \`batches\` (one row per batch received from the module:
idle or detail, lost events), \`meta\`, \`sockpit_columns\`.
Views: \`session_overview\`, \`last_session\`, \`last_session_events\`, \`deliveries\`.
`;

const d = (schema: { properties: object }, key: string) =>
  (schema.properties as Record<string, { description?: string }>)[key]?.description ?? "";

/** Column descriptions; reuses format v1 descriptions when the column comes from it. */
export const COLUMNS: [table: string, column: string, description: string, unit?: string][] = [
  ["sessions", "id", "session number"],
  ["sessions", "name", "name given to the session (may be empty)"],
  ["sessions", "kind", "freeze: last minutes frozen; manual: recorded until stopped; trigger: automatic around a trigger"],
  ["sessions", "origin", "who started it: user (page or API), trigger (module in the game), mcp (an AI)"],
  ["sessions", "reason", "for a trigger: `source: reason` (error, rejection, game, anomaly, collector)"],
  ["sessions", "started_at", "start covered", "ms since 1970 (UTC)"],
  ["sessions", "ended_at", "end; NULL while the recording continues", "ms since 1970 (UTC)"],
  ["sessions", "started", "start, as ISO text (UTC)"],
  ["sessions", "ended", "end, as ISO text (UTC)"],
  ["sessions", "until", "planned end (automatic stop)", "ms since 1970 (UTC)"],
  ["sessions", "batches", "number of batches received from the module"],
  ["sessions", "events", "number of events"],
  ["sessions", "summary", "summary precomputed at the end of the session (JSON)"],
  ["sessions", "indexed", "1 when the events are stored in `events` (0: old session being converted)"],
  ["sessions", "kept", "1: kept by hand or exported, never removed by retention (age or number of sessions)"],
  ["sessions", "profile", "activity over the session: messages per slice (40 slices), scaled 0–1 (JSON array); computed at the end"],
  ["events", "id", "event number in this file"],
  ["events", "session_id", "session (sessions.id)"],
  ["events", "t", "event time", "ms since 1970 (UTC)"],
  ["events", "time", "event time, ISO text (UTC)"],
  ["events", "agent", "module that saw it (host:pid)"],
  ["events", "kind", "connect, disconnect, join, leave, in, out, bcast, wire, trigger"],
  ["events", "ns", "space (Socket.IO namespace)"],
  ["events", "sid", "client concerned (sender of an `in`, recipient of an `out`, client of a connect/disconnect/join/leave/wire)"],
  ["events", "ev", "event (message) name"],
  ["events", "bytes", d(InSchema, "bytes"), "bytes"],
  ["events", "msg_id", d(InSchema, "id")],
  ["events", "cause", d(OutSchema, "cause")],
  ["events", "sender", `broadcast: ${d(BcastSchema, "from")} — inferred from the exclusion of a single client; without \`cause\`, more likely an explicit exclusion (except)`],
  ["events", "targets", `broadcast, JSON: ${d(BcastSchema, "groups")}`],
  ["events", "excluded", `broadcast, JSON: ${d(BcastSchema, "except")}`],
  ["events", "recipients", `broadcast: ${d(BcastSchema, "n")}; trigger: ${d(TriggerSchema, "count")} (read \`occurrences\` instead)`],
  ["events", "occurrences", "trigger: number of identical triggers this row stands for (1, or more when the module grouped repeats); NULL for other kinds"],
  ["events", "group_name", "join / leave: group"],
  ["events", "wait_ms", `wire: ${d(WireSchema, "waitMs")}`, "ms"],
  ["events", "packets", `wire: ${d(WireSchema, "packets")}`],
  ["events", "unsent", `disconnect: ${d(DisconnectSchema, "unsent")}`],
  ["events", "reason", `disconnect: ${d(DisconnectSchema, "reason")}; trigger: ${d(TriggerSchema, "reason")}`],
  ["events", "trigger_source", "trigger: error (uncaught exception), rejection (unhandled promise rejection), game (call from the game), anomaly (network anomaly), collector (button, API, AI)"],
  ["events", "label", "connect: readable player name (if enabled by the game)"],
  ["deliveries", "recipient", "client that received the send (rebuilt for a broadcast)"],
  ["deliveries", "via", "direct (out), group (member of a target group), all (broadcast to the whole space)"],
  ["memberships", "group_name", "group"],
  ["memberships", "from_t", "joined the group", "ms since 1970 (UTC)"],
  ["memberships", "from_exact", "1: join seen (join); 0: at this time at the latest (snapshot, start of session)"],
  ["memberships", "to_t", "left; NULL: still in it at the end of the session", "ms since 1970 (UTC)"],
  ["memberships", "to_exact", "1: leave seen (leave, disconnect); 0: at this time at the latest (snapshot)"],
  ["clients", "connected_at", "connection; NULL if before the start of the session", "ms since 1970 (UTC)"],
  ["clients", "disconnected_at", "disconnection; NULL if still connected at the end", "ms since 1970 (UTC)"],
  ["clients", "disconnect_reason", "reason given by Socket.IO (transport close, ping timeout…)"],
  ["clients", "unsent", d(DisconnectSchema, "unsent")],
  ["clients", "messages_in", "messages sent by this client to the server"],
  ["clients", "bytes_in", "bytes sent by this client", "bytes"],
  ["counters", "dir", "in (client → server), out (server → one client), bcast (broadcast)"],
  ["counters", "ev", "message name; (other) beyond 200 types; (unnamed)"],
  ["counters", "n", "messages in the window"],
  ["counters", "bytes", "bytes (once per message)", "bytes"],
  ["counters", "deliveries", "deliveries: 1 per direct send, n recipients per broadcast"],
  ["agent_windows", "mode", "watch: idle (counters only); detail: every event"],
  ["agent_windows", "cpu", "module cost estimated by itself", "% of one core"],
  ["agent_windows", "shed", "features cut by the cost ceiling (JSON): wire, cause"],
  ["agent_windows", "wire_delayed", "delayed network writes in the window"],
  ["agent_windows", "wire_unsent", "packets never written (departed clients)"],
  ["batches", "mode", "watch (idle) or detail"],
  ["batches", "dropped", "events lost by the module since the previous batch"],
  ["batches", "at", "batch received by the collector", "ms since 1970 (UTC)"],
  ["batches", "seq", "batch number at this agent (a gap = batches lost on the way)"],
  ["batches", "events", "events in the batch"],
  ["session_overview", "trigger_occurrences", "occurrences of the triggers recorded by this session, later repeats included (trigger_groups)"],
  ["trigger_groups", "fingerprint", "source and reason with every word containing a digit replaced by #: identical triggers share it"],
  ["trigger_groups", "session_id", "session that recorded the first occurrence (sessions.id)"],
  ["trigger_groups", "source", "error, rejection, game, anomaly"],
  ["trigger_groups", "reason", "reason of the first occurrence"],
  ["trigger_groups", "first_at", "first occurrence received", "ms since 1970 (UTC)"],
  ["trigger_groups", "last_at", "last occurrence received", "ms since 1970 (UTC)"],
  ["trigger_groups", "occurrences", "number of times this trigger happened: recorded once, the others only counted"],
  ["snapshots", "body", "full state (JSON): { t, namespaces: { <space>: { sockets: [{ sid, label?, groups }] } } }"],
];

/** `meta` values. */
export const META = (): Record<string, string> => ({
  schema_version: String(SCHEMA_VERSION),
  format_version: String(FORMAT_VERSION),
  producer: "Sockpit — the flight recorder for your WebSocket and Socket.IO traffic",
  collector_time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  collector_utc_offset_minutes: String(-new Date().getTimezoneOffset()),
  content: "never the message content: name, source, destination, estimated size",
});
