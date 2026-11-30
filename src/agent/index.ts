/**
 * Module d'observation à ajouter au serveur Socket.IO du jeu.
 *
 *   import { observe } from "./agent";
 *   const io = new Server(httpServer);
 *   observe(io, { collectorUrl: "http://127.0.0.1:4700/ingest" });
 *
 * Il ne modifie pas la logique du jeu : il écoute les connexions, les entrées et sorties
 * de room, les messages reçus et envoyés, et envoie des lots au collecteur toutes les 100 ms.
 * Aucune dépendance : les types Socket.IO sont décrits structurellement ci-dessous.
 */

import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { hostname } from "node:os";
import { estimateSize } from "./size.js";
import type { AgentMode, Batch, Counters, ObsEvent, Snapshot, TypeCounter } from "./types.js";

export type { AgentMode, Batch, Counters, ObsEvent, Snapshot, TypeCounter } from "./types.js";

/* ---------- Types structurels (compatibles Socket.IO 4.x) ---------- */

type AnyFn = (...args: any[]) => void;

interface BroadcastOptions {
  rooms: Set<string>;
  except?: Set<string>;
  flags?: Record<string, unknown>;
}

interface AdapterLike {
  rooms: Map<string, Set<string>>;
  sids: Map<string, Set<string>>;
  on(event: string, fn: AnyFn): unknown;
  off?(event: string, fn: AnyFn): unknown;
  broadcast(packet: any, opts: BroadcastOptions): unknown;
  broadcastWithAck?(packet: any, opts: BroadcastOptions, ...rest: any[]): unknown;
}

interface SocketLike {
  id: string;
  rooms: Set<string>;
  data?: any;
  onAny(fn: AnyFn): unknown;
  offAny?(fn?: AnyFn): unknown;
  onAnyOutgoing?(fn: AnyFn): unknown;
  offAnyOutgoing?(fn?: AnyFn): unknown;
  on(event: string, fn: AnyFn): unknown;
}

interface NamespaceLike {
  name: string;
  adapter: AdapterLike;
  sockets: Map<string, SocketLike>;
  on(event: string, fn: AnyFn): unknown;
  off?(event: string, fn: AnyFn): unknown;
}

interface ServerLike {
  of(name: string): NamespaceLike;
  on(event: string, fn: AnyFn): unknown;
  off?(event: string, fn: AnyFn): unknown;
}

/* ---------- Options ---------- */

/**
 * Réponse facultative du collecteur à chaque lot :
 * - `snapshot: true` demande un instantané au prochain lot (délai minimal : minSnapshotIntervalMs) ;
 * - `detail: true` : un administrateur regarde, le module envoie chaque événement.
 *   Toute réponse sans `detail: true` (ou un échec d'envoi) ramène le module en veille.
 */
export type TransportReply = void | { snapshot?: boolean; detail?: boolean };

export interface ObserveOptions {
  /** URL du collecteur. Défaut : $VISUALIZER_URL ou http://127.0.0.1:4700/ingest */
  collectorUrl?: string;
  /** En-têtes HTTP en plus (jeton d'accès plus tard). */
  headers?: Record<string, string>;
  /** Remplace l'envoi HTTP (tests, autre transport). */
  transport?: (batch: Batch) => TransportReply | Promise<TransportReply>;
  /** Namespaces observés. Défaut : ["/"]. "*" = tous, y compris ceux créés plus tard. */
  namespaces?: string[] | "*";
  /** Nom lisible d'un joueur, par exemple socket.data.name. */
  label?: (socket: SocketLike) => string | undefined;
  /** Intervalle d'envoi des lots. Défaut : 100 ms. */
  flushIntervalMs?: number;
  /** Intervalle des instantanés joueurs/rooms. Défaut : 10 000 ms. */
  snapshotIntervalMs?: number;
  /**
   * Délai minimal entre deux instantanés réclamés par le collecteur (ou après une panne).
   * Un collecteur défaillant ou malveillant ne peut pas en forcer un à chaque lot. Défaut : 1 000 ms.
   */
  minSnapshotIntervalMs?: number;
  /** Taille maximale du tampon ; au-delà, les événements sont perdus et comptés. Défaut : 100 000. */
  maxBuffer?: number;
  /** "estimate" (défaut) ou "off" pour ne pas calculer la taille. */
  size?: "estimate" | "off";
  /** Identifiant de ce serveur. Défaut : hostname:pid. */
  id?: string;
  /**
   * "auto" (défaut) : veille légère jusqu'à ce que le collecteur demande le détail.
   * "detail" : chaque événement est toujours envoyé (tests, usage explicite).
   */
  mode?: "auto" | "detail";
  /** Intervalle des compteurs, et des lots en veille. Défaut : 1 000 ms. */
  countersIntervalMs?: number;
  /** Nombre maximal de types d'événement comptés par fenêtre ; au-delà : "(autre)". Défaut : 200. */
  maxTypes?: number;
}

export interface ObserverStats {
  events: number;
  dropped: number;
  batchesSent: number;
  batchesFailed: number;
  buffered: number;
  mode: AgentMode;
}

export interface Observer {
  stats(): ObserverStats;
  /** Envoie immédiatement ce qui est en tampon. */
  flush(): Promise<void>;
  /** Détache le module et envoie le dernier lot. */
  stop(): Promise<void>;
}

/* ---------- Module ---------- */

/** Serveurs déjà observés : un second branchement renvoie le même observateur. */
const active = new WeakMap<object, Observer>();

/** Vrai si ce serveur est déjà observé (par observe() ou par le chargement au démarrage). */
export function isObserved(server: object): boolean {
  return active.has(server);
}

/**
 * Branche le module sur un serveur Socket.IO 4.x (le `io` de `new Server(...)`).
 * Appelé deux fois sur le même serveur, il renvoie l'observateur existant (pas de double comptage).
 */
export function observe(server: { of(name: string): unknown }, options: ObserveOptions = {}): Observer {
  const existing = active.get(server);
  if (existing) return existing;
  const io = server as unknown as ServerLike;
  const collectorUrl =
    options.collectorUrl ?? process.env.VISUALIZER_URL ?? "http://127.0.0.1:4700/ingest";
  const flushIntervalMs = options.flushIntervalMs ?? 100;
  const snapshotIntervalMs = options.snapshotIntervalMs ?? 10_000;
  const minSnapshotIntervalMs = options.minSnapshotIntervalMs ?? 1_000;
  const maxBuffer = options.maxBuffer ?? 100_000;
  const measure = options.size !== "off";
  const fixedDetail = options.mode === "detail";
  const countersIntervalMs = options.countersIntervalMs ?? 1_000;
  const maxTypes = options.maxTypes ?? 200;
  const agent = { id: options.id ?? `${hostname()}:${process.pid}`, host: hostname(), pid: process.pid };

  const http = options.transport ? undefined : httpTransport(collectorUrl, options.headers ?? {});
  const send = options.transport ?? http!.send;

  let buffer: ObsEvent[] = [];
  let dropped = 0;
  let seq = 0;
  let inFlight = false;
  let lastSnapshot = 0;
  // Instantané réclamé (collecteur ou panne) et date du dernier instantané réclamé envoyé.
  let snapshotWanted = false;
  let lastForcedSnapshot = -Infinity;
  const stats = { events: 0, dropped: 0, batchesSent: 0, batchesFailed: 0 };
  const cleanups: (() => void)[] = [];
  const observed = new Map<string, NamespaceLike>();

  let stopped = false;
  let detail = fixedDetail;

  /* ----- Compteurs (veille comme détail) ----- */

  // sens → nom d'événement → compteur. Remis à zéro à chaque envoi de compteurs.
  let byDir = { in: new Map<string, TypeCounter>(), out: new Map<string, TypeCounter>(), bcast: new Map<string, TypeCounter>() };
  let typeCount = 0;
  let countersFrom = Date.now();
  // Le premier lot part tout de suite : le collecteur peut demander le détail sans attendre.
  let lastCountersSent = -Infinity;

  const count = (dir: TypeCounter["dir"], ev: string, bytes: number, deliveries: number) => {
    const map = byDir[dir];
    let c = map.get(ev);
    if (!c) {
      // Les noms d'événement viennent des clients : leur nombre est plafonné.
      if (typeCount >= maxTypes) ev = OTHER;
      c = map.get(ev);
      if (!c) {
        c = { dir, ev, n: 0, bytes: 0, deliveries: 0 };
        map.set(ev, c);
        typeCount++;
      }
    }
    c.n++;
    c.bytes += bytes;
    c.deliveries += deliveries;
  };

  const takeCounters = (now: number): Counters => {
    const types: TypeCounter[] = [];
    for (const map of Object.values(byDir)) for (const c of map.values()) types.push(c);
    let players = 0;
    let groups = 0;
    for (const nsp of observed.values()) {
      try {
        players += nsp.sockets.size;
        const adapter = nsp.adapter;
        // La room personnelle de chaque socket porte son id : elle n'est pas un groupe.
        for (const [room, members] of adapter.rooms) if (members.size > 0 && !adapter.sids.has(room)) groups++;
      } catch {
        /* état illisible : compteurs partiels */
      }
    }
    const counters: Counters = { from: countersFrom, to: now, players, groups, types };
    byDir = { in: new Map(), out: new Map(), bcast: new Map() };
    typeCount = 0;
    countersFrom = now;
    return counters;
  };

  const push = (e: ObsEvent) => {
    if (stopped) return;
    stats.events++;
    if (e.k === "in") count("in", e.ev, e.bytes, 0);
    else if (e.k === "out") count("out", e.ev, e.bytes, 1);
    else if (e.k === "bcast") count("bcast", e.ev, e.bytes, e.n);
    if (!detail) return; // veille : seuls les compteurs partent
    if (buffer.length >= maxBuffer) {
      dropped++;
      stats.dropped++;
      return;
    }
    buffer.push(e);
  };

  /** Enveloppe un écouteur posé sur le jeu : une erreur du module ne remonte jamais au jeu. */
  const safe = <F extends AnyFn>(fn: F): F =>
    ((...args: any[]) => {
      try {
        fn(...args);
      } catch {
        /* le module ne doit jamais casser le jeu */
      }
    }) as F;

  const sizeOf = (data: readonly unknown[]) => (measure ? estimateSize(data) : 0);

  const safeLabel = (socket: SocketLike): string | undefined => {
    if (!options.label) return undefined;
    try {
      return options.label(socket);
    } catch {
      return undefined;
    }
  };

  /* ----- Observation d'un namespace ----- */

  const watchNamespace = (nsp: NamespaceLike) => {
    if (observed.has(nsp.name)) return;
    observed.set(nsp.name, nsp);
    const ns = nsp.name;

    // Profondeur de diffusion en cours : pendant une diffusion, l'adaptateur appelle les
    // écouteurs sortants de chaque destinataire. On les ignore, la diffusion compte pour un.
    let broadcasting = 0;

    const attachSocket = (socket: SocketLike) => {
      const connected: Extract<ObsEvent, { k: "connect" }> = { k: "connect", t: Date.now(), ns, sid: socket.id };
      push(connected);
      // Le module est branché avant les gestionnaires du jeu : le nom du joueur
      // (socket.data.name…) n'est connu qu'après eux. On le lit juste après.
      if (options.label) queueMicrotask(() => { connected.label = safeLabel(socket); });

      const onIn: AnyFn = safe((event: string, ...args: unknown[]) => {
        push({ k: "in", t: Date.now(), ns, sid: socket.id, ev: evName(event), bytes: sizeOf([event, ...args]) });
      });
      socket.onAny(onIn);

      const onOut: AnyFn = safe((event: string, ...args: unknown[]) => {
        if (broadcasting > 0) return;
        push({ k: "out", t: Date.now(), ns, sid: socket.id, ev: evName(event), bytes: sizeOf([event, ...args]) });
      });
      socket.onAnyOutgoing?.(onOut);

      socket.on("disconnect", safe((reason: unknown) => {
        push({ k: "disconnect", t: Date.now(), ns, sid: socket.id, reason: String(reason) });
      }));

      cleanups.push(() => {
        socket.offAny?.(onIn);
        socket.offAnyOutgoing?.(onOut);
      });
    };

    const onConnection: AnyFn = safe((socket: SocketLike) => attachSocket(socket));
    nsp.on("connection", onConnection);
    cleanups.push(() => nsp.off?.("connection", onConnection));
    for (const socket of nsp.sockets.values()) attachSocket(socket);

    // Diffusions et rooms : tout passe par l'adaptateur du namespace.
    const record = (adapter: AdapterLike, packet: any, opts: BroadcastOptions) => {
      const data: unknown[] = Array.isArray(packet?.data) ? packet.data : [];
      const rooms = opts?.rooms ?? new Set<string>();
      const except = opts?.except ?? new Set<string>();
      push({
        k: "bcast",
        t: Date.now(),
        ns,
        from: inferSender(except, nsp),
        rooms: [...rooms],
        except: [...except],
        ev: evName(data[0] ?? ""),
        bytes: sizeOf(data),
        n: countRecipients(adapter, rooms, except),
      });
    };

    /** Branche le module sur un adaptateur ; renvoie de quoi le débrancher. */
    const instrumentAdapter = (adapter: AdapterLike): (() => void) => {
      const undo: (() => void)[] = [];

      // Entrées et sorties de room (la room personnelle de chaque socket est ignorée).
      const onJoin: AnyFn = safe((room: string, sid: string) => {
        if (room !== sid) push({ k: "join", t: Date.now(), ns, sid, room: String(room) });
      });
      const onLeave: AnyFn = safe((room: string, sid: string) => {
        if (room !== sid) push({ k: "leave", t: Date.now(), ns, sid, room: String(room) });
      });
      adapter.on("join-room", onJoin);
      adapter.on("leave-room", onLeave);
      undo.push(() => {
        adapter.off?.("join-room", onJoin);
        adapter.off?.("leave-room", onLeave);
      });

      // Diffusions : on enveloppe broadcast et broadcastWithAck de l'instance d'adaptateur.
      for (const method of ["broadcast", "broadcastWithAck"] as const) {
        const original = adapter[method];
        if (typeof original !== "function") continue;
        const wrapped = function (this: AdapterLike, packet: any, opts: BroadcastOptions, ...rest: any[]) {
          try {
            record(adapter, packet, opts);
          } catch {
            /* le module ne doit jamais casser le jeu */
          }
          broadcasting++;
          try {
            return (original as AnyFn).call(this, packet, opts, ...rest);
          } finally {
            broadcasting--;
          }
        };
        (adapter as any)[method] = wrapped;
        undo.push(() => {
          if ((adapter as any)[method] === wrapped) (adapter as any)[method] = original;
        });
      }
      return () => undo.splice(0).forEach((u) => u());
    };

    // Le jeu peut remplacer l'adaptateur après le branchement (io.adapter(createAdapter(...))
    // pour Redis) : Socket.IO réassigne alors nsp.adapter. On suit ce remplacement.
    let currentAdapter = nsp.adapter;
    let undoAdapter = instrumentAdapter(currentAdapter);
    const descriptor = Object.getOwnPropertyDescriptor(nsp, "adapter");
    if (!descriptor || descriptor.configurable) {
      Object.defineProperty(nsp, "adapter", {
        configurable: true,
        enumerable: true,
        get: () => currentAdapter,
        set: (next: AdapterLike) => {
          undoAdapter();
          currentAdapter = next;
          undoAdapter = instrumentAdapter(next);
        },
      });
      cleanups.push(() => {
        undoAdapter();
        Object.defineProperty(nsp, "adapter", { value: currentAdapter, writable: true, configurable: true, enumerable: true });
      });
    } else {
      cleanups.push(() => undoAdapter());
    }
  };

  /* ----- Namespaces à observer ----- */

  if (options.namespaces === "*") {
    const existing: Map<string, NamespaceLike> | undefined = (io as any)._nsps;
    if (existing) for (const nsp of existing.values()) watchNamespace(nsp);
    else watchNamespace(io.of("/"));
    const onNew: AnyFn = (nsp: NamespaceLike) => watchNamespace(nsp);
    io.on("new_namespace", onNew);
    cleanups.push(() => io.off?.("new_namespace", onNew));
  } else {
    for (const name of options.namespaces ?? ["/"]) watchNamespace(io.of(name));
  }

  /* ----- Envoi des lots ----- */

  const snapshot = (): Snapshot => {
    const namespaces: Snapshot["namespaces"] = {};
    for (const [name, nsp] of observed) {
      namespaces[name] = {
        sockets: [...nsp.sockets.values()].map((s) => ({
          sid: s.id,
          label: safeLabel(s),
          rooms: [...s.rooms].filter((r) => r !== s.id),
        })),
      };
    }
    return { t: Date.now(), namespaces };
  };

  const flush = async () => {
    if (inFlight) return; // un seul envoi à la fois ; le tampon continue de se remplir
    const now = Date.now();
    const countersDue = now - lastCountersSent >= countersIntervalMs;
    // L'instantané (liste des joueurs et de leurs groupes) ne part qu'en mode détail.
    const scheduled = detail && now - lastSnapshot >= snapshotIntervalMs;
    const forced = detail && !scheduled && snapshotWanted && now - lastForcedSnapshot >= minSnapshotIntervalMs;
    const needSnapshot = scheduled || forced;
    if (!detail && !countersDue) return; // veille : un lot par fenêtre de compteurs
    if (buffer.length === 0 && dropped === 0 && !needSnapshot && !countersDue) return;

    const batch: Batch = { v: 0, agent, seq: seq++, t: now, mode: detail ? "detail" : "watch", dropped, events: buffer };
    if (countersDue) {
      batch.counters = takeCounters(now);
      lastCountersSent = now;
    }
    if (needSnapshot) {
      batch.snapshot = snapshot();
      lastSnapshot = now;
      snapshotWanted = false;
      if (forced) lastForcedSnapshot = now;
    }
    buffer = [];
    dropped = 0;
    inFlight = true;
    try {
      const reply = await send(batch);
      stats.batchesSent++;
      // Collecteur redémarré ou lancé en retard : il demande l'état complet.
      if (reply && reply.snapshot) snapshotWanted = true;
      if (!fixedDetail) setDetail(!!(reply && reply.detail));
    } catch {
      // Collecteur absent ou lent : le lot est perdu et compté dans le suivant.
      stats.batchesFailed++;
      dropped += batch.dropped + batch.events.length;
      stats.dropped += batch.events.length;
      snapshotWanted = true; // renvoyer un instantané dès que le collecteur revient
      if (!fixedDetail) setDetail(false); // sans collecteur, personne ne regarde
    } finally {
      inFlight = false;
    }
  };

  /** Passage veille ↔ détail. En entrant en détail, le collecteur a besoin de l'état complet. */
  const setDetail = (next: boolean) => {
    if (next === detail) return;
    detail = next;
    if (next) snapshotWanted = true;
    else buffer = []; // retour en veille : le détail non envoyé n'a plus de destinataire
  };

  const timer = setInterval(() => void flush(), flushIntervalMs);
  timer.unref();

  const observer: Observer = {
    stats: () => ({ ...stats, buffered: buffer.length, mode: detail ? "detail" : "watch" }),
    flush,
    async stop() {
      active.delete(server);
      clearInterval(timer);
      for (const c of cleanups.splice(0)) c();
      while (inFlight) await new Promise((r) => setTimeout(r, 10));
      await flush();
      stopped = true;
      http?.close();
    },
  };
  active.set(server, observer);
  return observer;
}

/* ---------- Envoi HTTP ---------- */

/**
 * Client HTTP minimal avec connexion gardée ouverte (keep-alive).
 * Plus léger que fetch : au banc d'essai, fetch coûtait environ 1 point de CPU au pic.
 * Les connexions inactives n'empêchent pas le processus de s'arrêter.
 */
function httpTransport(url: string, headers: Record<string, string>) {
  const target = new URL(url);
  const secure = target.protocol === "https:";
  const agent = secure ? new HttpsAgent({ keepAlive: true, maxSockets: 1 }) : new HttpAgent({ keepAlive: true, maxSockets: 1 });
  const request = secure ? httpsRequest : httpRequest;

  const send = (batch: Batch) =>
    new Promise<TransportReply>((resolve, reject) => {
      const body = JSON.stringify(batch);
      const req = request(
        target,
        {
          method: "POST",
          agent,
          timeout: 2_000,
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", reject);
          res.on("end", () => {
            if (status < 200 || status >= 300) return reject(new Error(`collector ${status}`));
            if (status !== 200 || chunks.length === 0) return resolve(undefined);
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as TransportReply);
            } catch {
              resolve(undefined);
            }
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("collector timeout")));
      req.on("error", reject);
      req.end(body);
    });

  return { send, close: () => agent.destroy() };
}

/* ---------- Utilitaires ---------- */

/** Libellé regroupant les types d'événement au-delà du plafond. */
const OTHER = "(autre)";
/** Longueur maximale d'un nom d'événement (il vient du client). */
const MAX_EV_LENGTH = 100;

function evName(event: unknown): string {
  const s = String(event);
  return s.length > MAX_EV_LENGTH ? s.slice(0, MAX_EV_LENGTH) : s;
}

/** socket.to(room).emit exclut l'émetteur : une exclusion d'un seul socket connecté le désigne. */
function inferSender(except: Set<string>, nsp: NamespaceLike): string {
  if (except.size === 1) {
    const [only] = except;
    if (nsp.sockets.has(only)) return only;
  }
  return "server";
}

function countRecipients(adapter: AdapterLike, rooms: Set<string>, except: Set<string>): number {
  const excluded = new Set<string>();
  for (const r of except) {
    const members = adapter.rooms.get(r);
    if (members) for (const id of members) excluded.add(id);
  }
  if (rooms.size === 0) {
    let n = 0;
    for (const id of adapter.sids.keys()) if (!excluded.has(id)) n++;
    return n;
  }
  if (rooms.size === 1) {
    const [only] = rooms;
    const members = adapter.rooms.get(only);
    if (!members) return 0;
    if (excluded.size === 0) return members.size;
    let n = 0;
    for (const id of members) if (!excluded.has(id)) n++;
    return n;
  }
  const seen = new Set<string>();
  for (const r of rooms) {
    const members = adapter.rooms.get(r);
    if (members) for (const id of members) if (!excluded.has(id)) seen.add(id);
  }
  return seen.size;
}
