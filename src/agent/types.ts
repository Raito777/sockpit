/**
 * Format d'événement v0 : le contrat entre le module (agent), le collecteur et la page.
 * Jamais le contenu des messages : seulement le nom, la provenance, la destination et la taille.
 */

export type ObsEvent =
  | { k: "connect"; t: number; ns: string; sid: string; label?: string }
  | { k: "disconnect"; t: number; ns: string; sid: string; reason: string }
  | { k: "join"; t: number; ns: string; sid: string; room: string }
  | { k: "leave"; t: number; ns: string; sid: string; room: string }
  /** joueur → serveur */
  | { k: "in"; t: number; ns: string; sid: string; ev: string; bytes: number }
  /** serveur → un seul joueur (socket.emit) */
  | { k: "out"; t: number; ns: string; sid: string; ev: string; bytes: number }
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
    };

export type ObsEventKind = ObsEvent["k"];

export interface Snapshot {
  t: number;
  namespaces: Record<
    string,
    { sockets: { sid: string; label?: string; rooms: string[] }[] }
  >;
}

export interface Batch {
  v: 0;
  agent: { id: string; host: string; pid: number };
  seq: number;
  t: number;
  /** événements perdus depuis le lot précédent (tampon plein ou collecteur injoignable) */
  dropped: number;
  events: ObsEvent[];
  snapshot?: Snapshot;
}
