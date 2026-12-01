/**
 * Schéma du fichier SQLite des sessions (version 2).
 *
 * Le fichier doit pouvoir être donné tel quel à une personne ou à une IA : il se décrit lui-même
 * (`sockpit_readme`, `sockpit_columns`, `meta`), et ses événements sont rangés une ligne par
 * événement, avec des index (`events`). Les lots du module ne sont pas gardés tels quels : la relecture
 * dans la page les reconstitue (`SessionStore.replay`). `batches` ne garde qu'une ligne par lot reçu.
 */

import { BcastSchema, DisconnectSchema, FORMAT_VERSION, InSchema, OutSchema, TriggerSchema, WireSchema } from "@sockpit/protocol";

export const SCHEMA_VERSION = 2;

/** Heure ISO (UTC) d'une colonne en millisecondes. */
const iso = (col: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${col} / 1000.0, 'unixepoch')`;

/** Tables et index ; `IF NOT EXISTS` partout : appliqué à chaque ouverture. */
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

/** Index des versions de travail de l'étape 8, remplacés (coûteux à l'écriture). */
export const DROPPED_INDEXES = ["events_by_type", "events_membership"];

/** Colonnes ajoutées à `sessions` et `batches` en version 2 (ajoutées si absentes). */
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
];

/** Vues : recréées à chaque ouverture (elles ne gardent rien). */
export const VIEWS = `
DROP VIEW IF EXISTS session_overview;
CREATE VIEW session_overview AS
SELECT id, name, kind, origin, reason, started, ended,
  round((coalesce(ended_at, (SELECT max(t) FROM events e WHERE e.session_id = s.id), started_at) - started_at) / 1000.0, 1) AS duration_s,
  ended_at IS NULL AS recording,
  events,
  json_extract(summary, '$.clients') AS clients,
  json_extract(summary, '$.groups') AS groups,
  json_extract(summary, '$.headline') AS headline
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

/** Texte lu par qui ouvre le fichier (personne ou IA). Markdown. */
export const README = `# Fichier d'enregistrements Sockpit

Sockpit enregistre le trafic WebSocket / Socket.IO d'un serveur (un jeu, en général) : qui envoie quel
message, à qui, quand, de quelle taille. **Jamais le contenu des messages.** Identifiants de joueurs
anonymes ; noms des groupes (rooms) remplacés par une empreinte, sauf si le jeu a demandé les noms en clair.

## Par où commencer

1. \`SELECT * FROM last_session;\` — la dernière session enregistrée (la plus récente). C'est presque
   toujours celle qu'on veut analyser.
2. \`SELECT summary FROM sessions WHERE id = (SELECT id FROM last_session);\` — un résumé précalculé
   (JSON) : durée, joueurs, groupes, types les plus lourds, plus gros émetteurs et destinataires,
   déclenchements, joueurs sortis de tous leurs groupes, anomalies, et \`notes\` en clair (à lire d'abord).
3. \`SELECT * FROM session_overview ORDER BY id DESC;\` — toutes les sessions, une ligne chacune.
4. \`SELECT table_name, column_name, description FROM sockpit_columns;\` — le sens de chaque colonne.

## Notions

- **Session** : un moment enregistré. \`kind\` dit comment : \`freeze\` (on a figé les dernières minutes),
  \`manual\` (enregistrement lancé puis arrêté), \`trigger\` (automatique : erreur du jeu, appel du jeu,
  anomalie réseau, bouton ; \`reason\` en donne la raison, 30 s avant et 30 s après). \`origin\` dit qui l'a
  lancée : \`user\` (page ou API), \`trigger\` (le module dans le jeu), \`mcp\` (une IA).
- **Agent** : le module Sockpit dans un processus serveur (\`agent\` = \`machine:pid\`).
- **Espace** (\`ns\`) : namespace Socket.IO. **Client** (\`sid\`) : une connexion (un joueur).
  \`label\` : nom lisible, seulement si le jeu l'a activé.
- **Groupe** (\`group_name\`, \`targets\`) : room Socket.IO (ou équivalent).
- **Sortes d'événements** (\`events.kind\`) : \`connect\`, \`disconnect\`, \`join\` / \`leave\` (entrée et sortie
  d'un groupe), \`in\` (client → serveur), \`out\` (serveur → un client), \`bcast\` (serveur → des groupes ou
  tout l'espace ; \`recipients\` = nombre de destinataires réels), \`wire\` (écriture sur le réseau retardée :
  client lent ou réseau saturé), \`trigger\` (déclenchement d'un enregistrement).
- **Cause → effet** : un message entrant (\`in\`) a un numéro \`msg_id\` ; les envois et changements de
  groupe faits pendant son traitement portent \`cause = msg_id\` (même \`agent\`).
- Heures : \`t\` en millisecondes depuis 1970 (UTC) ; \`time\`, \`started\`, \`ended\` en texte ISO UTC.
  Heure locale du lecteur : \`datetime(t / 1000, 'unixepoch', 'localtime')\`.

## Ce qui n'est pas exact

- \`deliveries\` (qui a reçu quoi) est **reconstitué** à partir des appartenances aux groupes
  (\`memberships\`). Une appartenance dont le début ou la fin n'a pas été vu porte \`from_exact = 0\` ou
  \`to_exact = 0\` : elle est déduite d'un instantané ou du début de la session.
- \`bytes\` est une estimation de la taille JSON, pas la taille exacte sur le réseau.
- « Reçu » veut dire « écrit sur le réseau par le serveur ». Le serveur ne sait pas si le client a lu le
  message. Une écriture retardée puis faite donne un événement \`wire\` ; une écriture **bloquée jusqu'au
  départ du client** n'en donne pas : elle apparaît seulement à la déconnexion (\`disconnect.unsent\`,
  \`clients.unsent\` : paquets restés dans la file d'envoi, ce sont les derniers envois à ce client).
- \`bcast.sender\` est déduit : une diffusion qui exclut un seul client est attribuée à ce client
  (\`socket.to(room)\` exclut l'émetteur). Si cette diffusion n'a pas de \`cause\` (elle ne répond pas à
  un message de ce client), c'est plutôt une exclusion explicite (\`except\`) faite par le serveur.
- Des sessions peuvent se recouvrir (un déclenchement pendant un enregistrement, par exemple) : leurs
  événements sont alors en double, chacun dans sa session. \`summary.overlapping_sessions\` les cite.
- Noms des groupes anonymisés : la « room 3 » d'un message d'erreur ne peut pas être retrouvée.
- En veille (\`batches.mode = 'watch'\`), le module n'envoie que des compteurs (\`counters\`) : pas de détail
  par message pour ces périodes. \`batches.dropped\` > 0 : événements perdus par le module.
- \`agent_windows.shed\` : fonctions coupées par le plafond de coût du module (\`wire\` = écriture sur le
  réseau non suivie, \`cause\` = lien cause → effet absent) pendant cette fenêtre.

## Exemples de requêtes

\`\`\`sql
-- Événements de la dernière session, dans l'ordre
SELECT time, kind, sid, ev, bytes, targets, recipients FROM last_session_events ORDER BY t LIMIT 200;

-- Tout ce qu'un joueur a envoyé et reçu dans la dernière session
SELECT time, kind, ev, bytes FROM events WHERE session_id = (SELECT id FROM last_session) AND sid = 'ID' ORDER BY t;
SELECT time, ev, via FROM deliveries WHERE session_id = (SELECT id FROM last_session) AND recipient = 'ID' ORDER BY t;

-- Les groupes d'un joueur, avec les heures d'entrée et de sortie
SELECT group_name, from_t, from_exact, to_t, to_exact FROM memberships
WHERE session_id = (SELECT id FROM last_session) AND sid = 'ID' ORDER BY from_t;

-- Ce qu'un message entrant a provoqué (cause → effet)
SELECT e.time, e.kind, e.ev, e.sid, e.targets FROM events e JOIN events c
  ON c.session_id = e.session_id AND c.agent = e.agent AND c.msg_id = e.cause
WHERE c.id = 123;

-- Bande passante par type (octets livrés : une diffusion compte autant de fois que de destinataires)
SELECT dir, ev, sum(n) AS messages, sum(bytes) AS bytes, sum(deliveries) AS deliveries FROM counters
WHERE session_id = (SELECT id FROM last_session) GROUP BY dir, ev ORDER BY bytes DESC;

-- Déclenchements et anomalies
SELECT time, trigger_source, reason FROM events WHERE session_id = (SELECT id FROM last_session) AND kind = 'trigger';
SELECT time, sid, wait_ms, packets FROM events WHERE session_id = (SELECT id FROM last_session) AND kind = 'wire' ORDER BY wait_ms DESC;
\`\`\`

## Tables

\`sessions\`, \`events\` (une ligne par événement), \`deliveries\` (vue : destinataires reconstitués),
\`memberships\` (qui était dans quel groupe, quand), \`clients\` (un joueur par ligne : connexion,
déconnexion, nom), \`counters\` (messages et octets par type et par seconde, aussi en veille),
\`agent_windows\` (par seconde : joueurs, groupes, coût du module, écritures retardées), \`snapshots\`
(états complets : joueurs et groupes), \`session_agents\`, \`batches\` (une ligne par lot reçu du module :
veille ou détail, événements perdus), \`meta\`, \`sockpit_columns\`.
Vues : \`session_overview\`, \`last_session\`, \`last_session_events\`, \`deliveries\`.
`;

const d = (schema: { properties: object }, key: string) =>
  (schema.properties as Record<string, { description?: string }>)[key]?.description ?? "";

/** Description des colonnes ; reprend les descriptions du format v1 quand la colonne en vient. */
export const COLUMNS: [table: string, column: string, description: string, unit?: string][] = [
  ["sessions", "id", "numéro de la session"],
  ["sessions", "name", "nom donné à la session (peut être vide)"],
  ["sessions", "kind", "freeze : dernières minutes figées ; manual : enregistrée jusqu'à l'arrêt ; trigger : automatique autour d'un déclenchement"],
  ["sessions", "origin", "qui l'a lancée : user (page ou API), trigger (module dans le jeu), mcp (une IA)"],
  ["sessions", "reason", "pour un déclenchement : `source: raison` (error, rejection, game, anomaly, collector)"],
  ["sessions", "started_at", "début couvert", "ms depuis 1970 (UTC)"],
  ["sessions", "ended_at", "fin ; NULL tant que l'enregistrement continue", "ms depuis 1970 (UTC)"],
  ["sessions", "started", "début, en texte ISO (UTC)"],
  ["sessions", "ended", "fin, en texte ISO (UTC)"],
  ["sessions", "until", "fin prévue (arrêt automatique)", "ms depuis 1970 (UTC)"],
  ["sessions", "batches", "nombre de lots reçus du module"],
  ["sessions", "events", "nombre d'événements"],
  ["sessions", "summary", "résumé précalculé à la fin de la session (JSON)"],
  ["sessions", "indexed", "1 quand les événements sont rangés dans `events` (0 : ancienne session en cours de conversion)"],
  ["events", "id", "numéro de l'événement dans ce fichier"],
  ["events", "session_id", "session (sessions.id)"],
  ["events", "t", "heure de l'événement", "ms depuis 1970 (UTC)"],
  ["events", "time", "heure de l'événement, texte ISO (UTC)"],
  ["events", "agent", "module qui l'a vu (machine:pid)"],
  ["events", "kind", "connect, disconnect, join, leave, in, out, bcast, wire, trigger"],
  ["events", "ns", "espace (namespace Socket.IO)"],
  ["events", "sid", "client concerné (émetteur d'un `in`, destinataire d'un `out`, client d'un connect/disconnect/join/leave/wire)"],
  ["events", "ev", "nom de l'événement (message)"],
  ["events", "bytes", d(InSchema, "bytes"), "octets"],
  ["events", "msg_id", d(InSchema, "id")],
  ["events", "cause", d(OutSchema, "cause")],
  ["events", "sender", `diffusion : ${d(BcastSchema, "from")} — déduit d'une exclusion d'un seul client ; sans \`cause\`, c'est plutôt une exclusion explicite (except)`],
  ["events", "targets", `diffusion, JSON : ${d(BcastSchema, "groups")}`],
  ["events", "excluded", `diffusion, JSON : ${d(BcastSchema, "except")}`],
  ["events", "recipients", `diffusion : ${d(BcastSchema, "n")}`],
  ["events", "group_name", "join / leave : groupe"],
  ["events", "wait_ms", `wire : ${d(WireSchema, "waitMs")}`, "ms"],
  ["events", "packets", `wire : ${d(WireSchema, "packets")}`],
  ["events", "unsent", `disconnect : ${d(DisconnectSchema, "unsent")}`],
  ["events", "reason", `disconnect : ${d(DisconnectSchema, "reason")} ; trigger : ${d(TriggerSchema, "reason")}`],
  ["events", "trigger_source", "trigger : error (exception non captée), rejection (promesse rejetée non gérée), game (appel du jeu), anomaly (anomalie réseau), collector (bouton, API, IA)"],
  ["events", "label", "connect : nom lisible du joueur (si activé par le jeu)"],
  ["deliveries", "recipient", "client qui a reçu l'envoi (reconstitué pour une diffusion)"],
  ["deliveries", "via", "direct (out), group (membre d'un groupe visé), all (diffusion à tout l'espace)"],
  ["memberships", "group_name", "groupe"],
  ["memberships", "from_t", "entrée dans le groupe", "ms depuis 1970 (UTC)"],
  ["memberships", "from_exact", "1 : entrée vue (join) ; 0 : au plus tard à cette heure (instantané, début de session)"],
  ["memberships", "to_t", "sortie ; NULL : encore dedans à la fin de la session", "ms depuis 1970 (UTC)"],
  ["memberships", "to_exact", "1 : sortie vue (leave, disconnect) ; 0 : au plus tard à cette heure (instantané)"],
  ["clients", "connected_at", "connexion ; NULL si avant le début de la session", "ms depuis 1970 (UTC)"],
  ["clients", "disconnected_at", "déconnexion ; NULL si encore connecté à la fin", "ms depuis 1970 (UTC)"],
  ["clients", "disconnect_reason", "raison donnée par Socket.IO (transport close, ping timeout…)"],
  ["clients", "unsent", d(DisconnectSchema, "unsent")],
  ["clients", "messages_in", "messages envoyés par ce client au serveur"],
  ["clients", "bytes_in", "octets envoyés par ce client", "octets"],
  ["counters", "dir", "in (client → serveur), out (serveur → un client), bcast (diffusion)"],
  ["counters", "ev", "nom du message ; (autre) au-delà de 200 types ; (sans nom)"],
  ["counters", "n", "messages dans la fenêtre"],
  ["counters", "bytes", "octets (une fois par message)", "octets"],
  ["counters", "deliveries", "livraisons : 1 par envoi direct, n destinataires par diffusion"],
  ["agent_windows", "mode", "watch : veille (compteurs seulement) ; detail : chaque événement"],
  ["agent_windows", "cpu", "coût du module estimé par lui-même", "% d'un cœur"],
  ["agent_windows", "shed", "fonctions coupées par le plafond de coût (JSON) : wire, cause"],
  ["agent_windows", "wire_delayed", "écritures sur le réseau retardées dans la fenêtre"],
  ["agent_windows", "wire_unsent", "paquets jamais écrits (clients partis)"],
  ["batches", "mode", "watch (veille) ou detail"],
  ["batches", "dropped", "événements perdus par le module depuis le lot précédent"],
  ["batches", "at", "réception du lot par le collecteur", "ms depuis 1970 (UTC)"],
  ["batches", "seq", "numéro du lot chez cet agent (un trou = lots perdus en route)"],
  ["batches", "events", "événements dans le lot"],
  ["snapshots", "body", "état complet (JSON) : { t, namespaces: { <espace>: { sockets: [{ sid, label?, groups }] } } }"],
];

/** Valeurs de `meta`. */
export const META = (): Record<string, string> => ({
  schema_version: String(SCHEMA_VERSION),
  format_version: String(FORMAT_VERSION),
  producer: "Sockpit — the flight recorder for your WebSocket and Socket.IO traffic",
  collector_time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  collector_utc_offset_minutes: String(-new Date().getTimezoneOffset()),
  content: "jamais le contenu des messages : nom, provenance, destination, taille estimée",
});
