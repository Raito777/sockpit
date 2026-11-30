/**
 * Format d'événement v0 : le contrat entre le module (agent), le collecteur et la page.
 * Jamais le contenu des messages : seulement le nom, la provenance, la destination et la taille.
 */

export type ObsEvent =
  | { k: "connect"; t: number; ns: string; sid: string; label?: string }
  | { k: "disconnect"; t: number; ns: string; sid: string; reason: string }
  | { k: "join"; t: number; ns: string; sid: string; room: string; cause?: number }
  | { k: "leave"; t: number; ns: string; sid: string; room: string; cause?: number }
  /**
   * joueur → serveur. `id` : numéro du message chez cet agent, repris par le champ `cause`
   * des envois qu'il déclenche (absent si le lien cause → effet est désactivé).
   */
  | { k: "in"; t: number; ns: string; sid: string; ev: string; bytes: number; id?: number }
  /** serveur → un seul joueur (socket.emit). `cause` : `id` du message entrant qui l'a déclenché */
  | { k: "out"; t: number; ns: string; sid: string; ev: string; bytes: number; cause?: number }
  /** serveur → une ou plusieurs rooms (io.to(room).emit, socket.to(room).emit, io.emit…) */
  | {
      k: "bcast";
      t: number;
      ns: string;
      /** id du joueur émetteur (déduit de la liste d'exclusion) ou "server" */
      from: string;
      /** rooms visées ; vide = tout le namespace */
      rooms: string[];
      except: string[];
      ev: string;
      bytes: number;
      /** nombre de destinataires sur ce serveur */
      n: number;
      /** `id` du message entrant qui a déclenché la diffusion (absent pour une boucle de jeu, un minuteur…) */
      cause?: number;
    }

  /**
   * Déclenchement d'un enregistrement : le module envoie les dernières secondes gardées en mémoire
   * (événements antérieurs à celui-ci), puis le détail pendant la durée d'enregistrement.
   * Pas de namespace : le déclenchement concerne tout le serveur.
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

export interface Snapshot {
  t: number;
  namespaces: Record<
    string,
    { sockets: { sid: string; label?: string; rooms: string[] }[] }
  >;
}

/** Compteurs d'un type de message sur la fenêtre (veille comme détail). */
export interface TypeCounter {
  /** sens : "in" (joueur → serveur), "out" (serveur → un joueur), "bcast" (serveur → groupes) */
  dir: "in" | "out" | "bcast";
  /** nom de l'événement ; "(autre)" regroupe les types au-delà du plafond */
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
  /** joueurs connectés et groupes non vides à la fin de la fenêtre (namespaces observés) */
  players: number;
  groups: number;
  types: TypeCounter[];
}

/**
 * Mode du module : "watch" (veille légère : compteurs seulement) ou "detail" (chaque événement).
 * Le collecteur le choisit par sa réponse à chaque lot (`{ "detail": true }` quand un administrateur regarde).
 */
export type AgentMode = "watch" | "detail";

export interface Batch {
  v: 0;
  agent: { id: string; host: string; pid: number };
  seq: number;
  t: number;
  mode: AgentMode;
  /** événements perdus depuis le lot précédent (tampon plein ou collecteur injoignable) */
  dropped: number;
  /** vide en veille */
  events: ObsEvent[];
  snapshot?: Snapshot;
  counters?: Counters;
}
