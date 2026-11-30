/**
 * Format d'événement v1 (figé le 30 novembre 2026) : le contrat entre le module (agent), le collecteur
 * et la page. Description complète : docs/format-v1.md. Ne change plus que par ajout de champs
 * facultatifs ; toute autre modification demande un format v2.
 *
 * Commun à tout WebSocket : chaque « source » (Socket.IO aujourd'hui, ws, uWebSockets.js,
 * Colyseus plus tard) traduit ses notions dans ce format. Le collecteur et la page ne connaissent
 * que ces notions génériques :
 * - espace (`ns`) : namespace Socket.IO, chemin d'un serveur ws… ("/" s'il n'y en a qu'un) ;
 * - client (`sid`) : une connexion (un joueur) ;
 * - groupe : room Socket.IO, topic uWebSockets.js, room Colyseus… Noms anonymisés par défaut.
 *
 * Jamais le contenu des messages : seulement le nom, la provenance, la destination et la taille.
 */

export type ObsEvent =
  /** un client se connecte ; `label` : nom lisible, facultatif et désactivé par défaut */
  | { k: "connect"; t: number; ns: string; sid: string; label?: string }
  /** un client part ; `unsent` : paquets restés dans sa file d'envoi, jamais écrits sur le réseau (si > 0) */
  | { k: "disconnect"; t: number; ns: string; sid: string; reason: string; unsent?: number }
  /** un client entre dans un groupe ; `cause` : `id` du message entrant dont le traitement l'a provoqué */
  | { k: "join"; t: number; ns: string; sid: string; group: string; cause?: number }
  | { k: "leave"; t: number; ns: string; sid: string; group: string; cause?: number }
  /**
   * client → serveur. `ev` : nom de l'événement (absent si la source n'en a pas, WebSocket brut).
   * `id` : numéro du message chez cet agent, repris par le champ `cause` des envois qu'il déclenche
   * (absent si le lien cause → effet est désactivé).
   */
  | { k: "in"; t: number; ns: string; sid: string; ev?: string; bytes: number; id?: number }
  /** serveur → un seul client */
  | { k: "out"; t: number; ns: string; sid: string; ev?: string; bytes: number; cause?: number }
  /** serveur → un ou plusieurs groupes, ou tout l'espace */
  | {
      k: "bcast";
      t: number;
      ns: string;
      /** client émetteur (quand la source sait le déduire) ou "server" */
      from: string;
      /** groupes visés ; vide = tout l'espace. Un `sid` y désigne un seul client. */
      groups: string[];
      /** groupes ou clients exclus */
      except: string[];
      ev?: string;
      bytes: number;
      /** nombre de destinataires sur ce serveur */
      n: number;
      /** `id` du message entrant qui a déclenché la diffusion (absent pour une boucle de jeu, un minuteur…) */
      cause?: number;
    }
  /**
   * Écrit sur le réseau après une attente (prototype) : `packets` paquets destinés à ce client ont
   * attendu `waitMs` dans sa file d'envoi avant d'être écrits (client lent, réseau saturé).
   * Sans cet événement, un envoi est écrit sur le réseau aussitôt.
   */
  | { k: "wire"; t: number; ns: string; sid: string; packets: number; waitMs: number }
  /**
   * Déclenchement d'un enregistrement : le module envoie les dernières secondes gardées en mémoire
   * (événements antérieurs à celui-ci), puis le détail pendant la durée d'enregistrement.
   * Pas d'espace : le déclenchement concerne tout le serveur.
   */
  | { k: "trigger"; t: number; source: TriggerSource; reason: string };

/**
 * Origine d'un déclenchement :
 * "error" exception non captée, "rejection" promesse rejetée non gérée,
 * "game" appel du jeu (sockpit.trigger), "anomaly" anomalie réseau détectée par le module,
 * "collector" demande du collecteur (bouton de l'interface, API HTTP).
 */
export type TriggerSource = "error" | "rejection" | "game" | "anomaly" | "collector";

export type ObsEventKind = ObsEvent["k"];

/** État complet : clients connectés et leurs groupes, par espace. Envoyé en mode détail seulement. */
export interface Snapshot {
  t: number;
  namespaces: Record<string, { sockets: { sid: string; label?: string; groups: string[] }[] }>;
}

/** Compteurs d'un type de message sur la fenêtre (veille comme détail). */
export interface TypeCounter {
  /** sens : "in" (client → serveur), "out" (serveur → un client), "bcast" (serveur → groupes) */
  dir: "in" | "out" | "bcast";
  /** nom de l'événement ; "(sans nom)" si la source n'en a pas, "(autre)" au-delà du plafond de types */
  ev: string;
  /** nombre de messages */
  n: number;
  /** octets estimés (somme) */
  bytes: number;
  /** livraisons : 1 par envoi direct, n destinataires par diffusion, 0 pour un message entrant */
  deliveries: number;
}

/** Compteurs agrégés, envoyés environ une fois par seconde, même sans administrateur (veille). */
export interface Counters {
  /** début et fin de la fenêtre couverte (ms) */
  from: number;
  to: number;
  /** clients connectés et groupes non vides à la fin de la fenêtre (espaces observés) */
  players: number;
  groups: number;
  types: TypeCounter[];
  /** écriture sur le réseau (prototype) : files d'envoi vidées après attente, attente maximale, paquets jamais écrits */
  wire?: { delayed: number; maxWaitMs: number; unsent: number };
  /**
   * Coût du module estimé par lui-même : `cpu` en % d'un cœur sur sa fenêtre glissante (5 s par
   * défaut) ; `shed` : fonctions coupées parce que ce coût a dépassé le plafond (3 % par défaut),
   * dans l'ordre de coupure. Absent si le plafond est désactivé.
   */
  load?: { cpu: number; shed?: Shed[] };
}

/** Fonctions que le module coupe au-delà de son plafond de coût : lien cause → effet, puis écriture sur le réseau. */
export type Shed = "cause" | "wire";

/**
 * Mode du module : "watch" (veille légère : compteurs seulement) ou "detail" (chaque événement).
 * Le collecteur le choisit par sa réponse à chaque lot (`{ "detail": true }` quand un administrateur regarde).
 */
export type AgentMode = "watch" | "detail";

/** Identité de l'agent : un processus serveur observé. */
export interface AgentInfo {
  id: string;
  host: string;
  pid: number;
  /** source : bibliothèque WebSocket observée ("socket.io" aujourd'hui ; "ws"… plus tard) */
  lib: string;
}

export interface Batch {
  v: 1;
  agent: AgentInfo;
  seq: number;
  t: number;
  mode: AgentMode;
  /** événements perdus depuis le lot précédent (tampon plein ou collecteur injoignable) */
  dropped: number;
  /** vide en veille (sauf fin d'un enregistrement) */
  events: ObsEvent[];
  snapshot?: Snapshot;
  counters?: Counters;
}

/**
 * Réponse facultative du collecteur à chaque lot (corps JSON d'une réponse 200 ; 204 = rien) :
 * - `snapshot: true` demande un instantané au prochain lot (délai minimal côté module) ;
 * - `detail: true` : un administrateur regarde, le module envoie chaque événement ;
 *   toute réponse sans `detail: true` (ou un échec d'envoi) ramène le module en veille ;
 * - `trigger: "raison"` déclenche un enregistrement (bouton de l'interface, API HTTP).
 */
export interface CollectorReply {
  snapshot?: boolean;
  detail?: boolean;
  trigger?: string;
}
