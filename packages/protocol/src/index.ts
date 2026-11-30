/**
 * Sockpit — format d'événement v1 (figé le 30 novembre 2026), décrit avec TypeBox.
 *
 * Une seule source pour le contrat entre le module (agent), le collecteur et la page :
 * - les schémas (`BatchSchema`, `CollectorReplySchema`…) sont du JSON Schema, validés par le
 *   collecteur (Fastify) et par les tests ;
 * - les types TypeScript (`Batch`, `ObsEvent`…) en sont déduits. Le module n'importe **que les
 *   types** (`import type`) : aucune dépendance à l'exécution.
 *
 * Description complète : docs/format-v1.md. Le format ne change plus que par ajout de champs
 * facultatifs ; toute autre modification demande un format v2.
 *
 * Commun à tout WebSocket : chaque « source » (Socket.IO aujourd'hui, ws, uWebSockets.js,
 * Colyseus plus tard) traduit ses notions dans ce format :
 * - espace (`ns`) : namespace Socket.IO, chemin d'un serveur ws… ("/" s'il n'y en a qu'un) ;
 * - client (`sid`) : une connexion (un joueur) ;
 * - groupe : room Socket.IO, topic uWebSockets.js, room Colyseus… Noms anonymisés par défaut.
 *
 * Jamais le contenu des messages : seulement le nom, la provenance, la destination et la taille.
 */

import Type, { type Static } from "typebox";

/** Version du format. */
export const FORMAT_VERSION = 1;

/* ---------- Limites (le collecteur les vérifie ; le module les respecte) ---------- */

/** Longueur maximale d'un nom d'événement (il vient du client). */
export const MAX_EV_LENGTH = 100;
/** Longueur maximale de la raison d'un déclenchement. */
export const MAX_REASON_LENGTH = 200;
/** Nombre maximal de types d'événement par fenêtre de compteurs (plus « (autre) » par sens). */
export const MAX_TYPES = 200;

const Ms = Type.Number({ description: "heure, en millisecondes depuis l'époque Unix" });
const Ns = Type.String({ description: "espace : namespace Socket.IO, chemin du serveur…" });
const Sid = Type.String({ description: "client : id de la connexion" });
const Ev = Type.String({ maxLength: MAX_EV_LENGTH, description: "nom de l'événement (absent si la source n'en a pas)" });
const Bytes = Type.Number({ minimum: 0, description: "taille estimée du message (approximation de la taille JSON)" });
const Cause = Type.Integer({ minimum: 0, description: "`id` du message entrant dont le traitement a produit cet envoi" });

/* ---------- Événements ---------- */

export const ConnectSchema = Type.Object({
  k: Type.Literal("connect"), t: Ms, ns: Ns, sid: Sid,
  label: Type.Optional(Type.String({ description: "nom lisible, facultatif et désactivé par défaut" })),
}, { description: "un client se connecte" });

export const DisconnectSchema = Type.Object({
  k: Type.Literal("disconnect"), t: Ms, ns: Ns, sid: Sid,
  reason: Type.String({ description: "raison donnée par la source" }),
  unsent: Type.Optional(Type.Integer({ minimum: 1, description: "paquets restés dans sa file d'envoi, jamais écrits sur le réseau" })),
}, { description: "un client part" });

export const JoinSchema = Type.Object({
  k: Type.Literal("join"), t: Ms, ns: Ns, sid: Sid, group: Type.String(), cause: Type.Optional(Cause),
}, { description: "un client entre dans un groupe" });

export const LeaveSchema = Type.Object({
  k: Type.Literal("leave"), t: Ms, ns: Ns, sid: Sid, group: Type.String(), cause: Type.Optional(Cause),
}, { description: "un client sort d'un groupe" });

export const InSchema = Type.Object({
  k: Type.Literal("in"), t: Ms, ns: Ns, sid: Sid, ev: Type.Optional(Ev), bytes: Bytes,
  id: Type.Optional(Type.Integer({ minimum: 0, description: "numéro du message chez cet agent, repris par `cause` (absent si le lien cause → effet est coupé)" })),
}, { description: "client → serveur" });

export const OutSchema = Type.Object({
  k: Type.Literal("out"), t: Ms, ns: Ns, sid: Sid, ev: Type.Optional(Ev), bytes: Bytes, cause: Type.Optional(Cause),
}, { description: "serveur → un seul client" });

export const BcastSchema = Type.Object({
  k: Type.Literal("bcast"), t: Ms, ns: Ns,
  from: Type.String({ description: "client émetteur (quand la source sait le déduire) ou \"server\"" }),
  groups: Type.Array(Type.String(), { description: "groupes visés ; vide = tout l'espace. Un `sid` y désigne un seul client." }),
  except: Type.Array(Type.String(), { description: "groupes ou clients exclus" }),
  ev: Type.Optional(Ev), bytes: Bytes,
  n: Type.Integer({ minimum: 0, description: "nombre de destinataires sur ce serveur" }),
  cause: Type.Optional(Cause),
}, { description: "serveur → un ou plusieurs groupes, ou tout l'espace" });

export const WireSchema = Type.Object({
  k: Type.Literal("wire"), t: Ms, ns: Ns, sid: Sid,
  packets: Type.Integer({ minimum: 0, description: "paquets du lot, ping et pong compris" }),
  waitMs: Type.Number({ minimum: 0, description: "attente entre la mise en file et l'écriture" }),
}, { description: "écrit sur le réseau après une attente (client lent, réseau saturé) ; sans cet événement, un envoi est écrit aussitôt" });

export const TriggerSourceSchema = Type.Union([
  Type.Literal("error"), Type.Literal("rejection"), Type.Literal("game"), Type.Literal("anomaly"), Type.Literal("collector"),
], { description: "error : exception non captée ; rejection : promesse rejetée non gérée ; game : appel du jeu ; anomaly : anomalie réseau ; collector : bouton de l'interface, API HTTP" });

export const TriggerSchema = Type.Object({
  k: Type.Literal("trigger"), t: Ms, source: TriggerSourceSchema,
  reason: Type.String({ maxLength: MAX_REASON_LENGTH, description: "pour une erreur : `Nom: message`, jamais la pile" }),
}, { description: "déclenchement d'un enregistrement : les événements qui le précèdent sont les dernières secondes gardées en mémoire" });

export const ObsEventSchema = Type.Union([
  ConnectSchema, DisconnectSchema, JoinSchema, LeaveSchema, InSchema, OutSchema, BcastSchema, WireSchema, TriggerSchema,
]);

/* ---------- Instantané, compteurs, lot, réponse ---------- */

export const SnapshotSchema = Type.Object({
  t: Ms,
  namespaces: Type.Record(Type.String(), Type.Object({
    sockets: Type.Array(Type.Object({ sid: Sid, label: Type.Optional(Type.String()), groups: Type.Array(Type.String()) })),
  })),
}, { description: "état complet : clients connectés et leurs groupes, par espace (mode détail seulement)" });

export const ShedSchema = Type.Union([Type.Literal("cause"), Type.Literal("wire")], {
  description: "fonction coupée par le plafond de coût : écriture sur le réseau, puis lien cause → effet",
});

export const TypeCounterSchema = Type.Object({
  dir: Type.Union([Type.Literal("in"), Type.Literal("out"), Type.Literal("bcast")]),
  ev: Type.String({ description: "nom ; \"(sans nom)\" si la source n'en a pas, \"(autre)\" au-delà du plafond de types" }),
  n: Type.Integer({ minimum: 0 }),
  bytes: Type.Number({ minimum: 0 }),
  deliveries: Type.Integer({ minimum: 0, description: "1 par envoi direct, n destinataires par diffusion, 0 pour un message entrant" }),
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
    cpu: Type.Number({ minimum: 0, description: "coût du module estimé par lui-même, en % d'un cœur" }),
    shed: Type.Optional(Type.Array(ShedSchema)),
  })),
}, { description: "compteurs agrégés, environ une fois par seconde, en veille comme en détail" });

export const AgentModeSchema = Type.Union([Type.Literal("watch"), Type.Literal("detail")]);

export const AgentInfoSchema = Type.Object({
  id: Type.String(),
  host: Type.String(),
  pid: Type.Integer(),
  lib: Type.String({ description: "source : \"socket.io\" aujourd'hui ; \"ws\"… plus tard" }),
});

export const BatchSchema = Type.Object({
  v: Type.Literal(1),
  agent: AgentInfoSchema,
  seq: Type.Integer({ minimum: 0 }),
  t: Ms,
  mode: AgentModeSchema,
  dropped: Type.Integer({ minimum: 0, description: "événements perdus depuis le lot précédent" }),
  events: Type.Array(ObsEventSchema),
  snapshot: Type.Optional(SnapshotSchema),
  counters: Type.Optional(CountersSchema),
}, { description: "lot envoyé par le module au collecteur (POST JSON)" });

export const CollectorReplySchema = Type.Object({
  snapshot: Type.Optional(Type.Boolean()),
  detail: Type.Optional(Type.Boolean()),
  trigger: Type.Optional(Type.String({ maxLength: MAX_REASON_LENGTH })),
}, { description: "réponse du collecteur à un lot ; toute réponse sans `detail: true` ramène le module en veille" });

/* ---------- Types déduits ---------- */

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
