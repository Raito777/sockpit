/**
 * Sockpit — module d'observation (agent) pour un serveur Socket.IO.
 *
 *   import { observe } from "@sockpit/agent";
 *   const io = new Server(httpServer);
 *   observe(io, { collectorUrl: "http://127.0.0.1:4700/ingest" });
 *
 * Il ne modifie pas la logique du jeu : il écoute les connexions, les entrées et sorties
 * de groupe (rooms), les messages reçus et envoyés, et envoie des lots au collecteur : compteurs en
 * veille, chaque événement quand un administrateur regarde ou après un déclenchement.
 * Aucune dépendance : les types Socket.IO sont décrits structurellement ci-dessous.
 */

import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { performance } from "node:perf_hooks";
import { estimateSize } from "./size.js";
import type { AgentInfo, AgentMode, Batch, CollectorReply, Counters, ObsEvent, Shed, Snapshot, TriggerSource, TypeCounter } from "./types.js";

export type { AgentInfo, AgentMode, Batch, CollectorReply, Counters, ObsEvent, Shed, Snapshot, TriggerSource, TypeCounter } from "./types.js";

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
  /** Socket.IO 4.x : appelée après les écouteurs onAny, exécute les gestionnaires du jeu. */
  dispatch?(event: unknown[]): unknown;
  /** Connexion engine.io sous-jacente (partagée par les namespaces d'un même client). */
  conn?: ConnLike;
}

interface ConnLike {
  writeBuffer?: unknown[];
  transport?: { writable?: boolean };
  on(event: string, fn: AnyFn): unknown;
  off?(event: string, fn: AnyFn): unknown;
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

/** Réponse du collecteur à un lot (voir CollectorReply), ou rien. */
export type TransportReply = void | CollectorReply;

export interface ObserveOptions {
  /** URL du collecteur. Défaut : $SOCKPIT_URL ou http://127.0.0.1:4700/ingest */
  collectorUrl?: string;
  /** En-têtes HTTP en plus (jeton d'accès plus tard). */
  headers?: Record<string, string>;
  /** Remplace l'envoi HTTP (tests, autre transport). */
  transport?: (batch: Batch) => TransportReply | Promise<TransportReply>;
  /** Namespaces observés. Défaut : ["/"]. "*" = tous, y compris ceux créés plus tard. */
  namespaces?: string[] | "*";
  /** Nom lisible d'un joueur, par exemple socket.data.name. Absent par défaut : joueurs anonymes. */
  label?: (socket: SocketLike) => string | undefined;
  /**
   * Noms des groupes (rooms) : "anonymous" (défaut) les remplace par une empreinte (HMAC à sel
   * aléatoire, stable pendant la vie du processus) ; "clear" les envoie tels quels.
   */
  groupNames?: "anonymous" | "clear";
  /** Intervalle d'envoi des lots. Défaut : 100 ms. */
  flushIntervalMs?: number;
  /** Intervalle des instantanés joueurs/groupes. Défaut : 10 000 ms. */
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
  /**
   * Tampon des dernières secondes, gardé en mémoire en veille sans rien envoyer, pour
   * l'enregistrement déclenché par une erreur. false = désactivé.
   * Défaut : 30 000 ms, borné à 16 Mo (estimation de l'empreinte mémoire des événements).
   */
  recent?: false | { ms?: number; maxBytes?: number };
  /** Durée d'envoi du détail après un déclenchement. Défaut : 30 000 ms. */
  recordMs?: number;
  /**
   * Écriture sur le réseau (prototype) : signale les paquets qui ont attendu au moins `slowMs` dans
   * la file d'envoi d'un client avant d'être écrits, et ceux jamais écrits à sa déconnexion.
   * Défaut : { slowMs: 50 }. false = désactivé.
   */
  wire?: false | { slowMs?: number };
  /**
   * Lien cause → effet : chaque envoi porte l'`id` du message entrant dont le gestionnaire l'a
   * produit, même après un await (AsyncLocalStorage). Défaut : true.
   */
  cause?: boolean;
  /**
   * Plafond de coût du module, en part d'un cœur (0.03 = 3 %). Le module estime son propre coût
   * (temps passé dans ses écouteurs, mesuré sur un appel sur 32, et dans la préparation des lots)
   * sur une fenêtre glissante de `windowMs`. Au-delà du plafond, il désactive d'abord l'écriture
   * sur le réseau (ses écouteurs, appelés à chaque paquet, sont ce qui coûte), puis le lien
   * cause → effet, et le signale dans les compteurs (`load`).
   * Il les rétablit, dans l'ordre inverse, quand son coût repasse sous la moitié du plafond depuis
   * au moins `holdMs` (doublé à chaque rechute, 10 minutes au plus).
   * Défaut : { maxCpu: 0.03, windowMs: 5 000, holdMs: 30 000 }. false = pas de plafond.
   */
  budget?: false | { maxCpu?: number; windowMs?: number; holdMs?: number };
  /** Déclenchements automatiques. */
  triggers?: {
    /** Exception non captée et promesse rejetée non gérée. Défaut : true. */
    errors?: boolean;
    /** Message plus gros que cette taille estimée (octets). Défaut : 512 Kio. false = désactivé. */
    maxMessageBytes?: number | false;
    /**
     * Rafale de déconnexions anormales (délai de ping dépassé, transport fermé ou en erreur) :
     * au moins `min` dans `windowMs`, et au moins `ratio` des joueurs. Défaut : 20 en 5 s et 10 %.
     */
    disconnectBurst?: false | { windowMs?: number; min?: number; ratio?: number };
  };
}

export interface ObserverStats {
  events: number;
  dropped: number;
  batchesSent: number;
  batchesFailed: number;
  buffered: number;
  mode: AgentMode;
  /** événements gardés dans le tampon des dernières secondes, et leur empreinte estimée */
  recent: number;
  recentBytes: number;
  /** enregistrements déclenchés, et déclenchements ignorés (trop nombreux pendant un enregistrement) */
  triggers: number;
  triggersSuppressed: number;
  /** coût estimé du module sur la dernière fenêtre (% d'un cœur), et fonctions coupées par le plafond */
  cpu: number;
  shed: Shed[];
}

export interface Observer {
  stats(): ObserverStats;
  /** Envoie immédiatement ce qui est en tampon. */
  flush(): Promise<void>;
  /** Déclenche un enregistrement : envoi des dernières secondes, puis du détail. */
  trigger(reason: string, source?: TriggerSource): void;
  /** Détache le module et envoie le dernier lot. */
  stop(): Promise<void>;
}

/* ---------- Module ---------- */

/** Serveurs déjà observés : un second branchement renvoie le même observateur. */
const active = new WeakMap<object, Observer>();

/**
 * Déclenche un enregistrement sur tous les serveurs observés de ce processus.
 * Sans dépendance au module, le jeu peut aussi écrire : process.emit("sockpit:trigger", "raison").
 */
export function trigger(reason: string): void {
  (process as NodeJS.EventEmitter).emit(TRIGGER_EVENT, reason);
}

/* Écouteurs de processus partagés par tous les observateurs : un seul de chaque, quel que soit
   le nombre de serveurs (évite l'avertissement MaxListenersExceeded de Node). */
type CrashHandler = (err: unknown, origin: string) => void;
type TriggerHandler = (reason: string) => void;
const crashHandlers = new Set<CrashHandler>();
const triggerHandlers = new Set<TriggerHandler>();
const TRIGGER_EVENT = "sockpit:trigger";

// Appelés depuis process.emit : une erreur ici remonterait au jeu (ou gênerait son arrêt).
function onProcessCrash(err: unknown, origin: string) {
  for (const h of crashHandlers) {
    try {
      h(err, origin);
    } catch {
      /* ne jamais gêner l'arrêt du processus */
    }
  }
}
function onProcessTrigger(reason: unknown) {
  for (const h of triggerHandlers) {
    try {
      h(String(reason));
    } catch {
      /* ne jamais casser le jeu */
    }
  }
}
function addProcessHandlers(crash: CrashHandler | undefined, trig: TriggerHandler): () => void {
  // uncaughtExceptionMonitor ne change pas le comportement de Node : l'exception reste non captée
  // et le processus s'arrête comme sans le module. Une promesse rejetée sans écouteur
  // « unhandledRejection » du jeu y arrive aussi (origin = "unhandledRejection", Node ≥ 15).
  // On n'écoute jamais uncaughtException ni unhandledRejection : leur seule présence change Node.
  if (crash) {
    if (crashHandlers.size === 0) process.on("uncaughtExceptionMonitor", onProcessCrash);
    crashHandlers.add(crash);
  }
  if (triggerHandlers.size === 0) process.on(TRIGGER_EVENT as "message", onProcessTrigger);
  triggerHandlers.add(trig);
  return () => {
    if (crash && crashHandlers.delete(crash) && crashHandlers.size === 0)
      process.off("uncaughtExceptionMonitor", onProcessCrash);
    if (triggerHandlers.delete(trig) && triggerHandlers.size === 0) process.off(TRIGGER_EVENT as "message", onProcessTrigger);
  };
}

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
    options.collectorUrl ?? process.env.SOCKPIT_URL ?? "http://127.0.0.1:4700/ingest";
  const flushIntervalMs = options.flushIntervalMs ?? 100;
  const snapshotIntervalMs = options.snapshotIntervalMs ?? 10_000;
  const minSnapshotIntervalMs = options.minSnapshotIntervalMs ?? 1_000;
  const maxBuffer = options.maxBuffer ?? 100_000;
  const measure = options.size !== "off";
  const fixedDetail = options.mode === "detail";
  const countersIntervalMs = options.countersIntervalMs ?? 1_000;
  const maxTypes = options.maxTypes ?? 200;
  const recentMs = options.recent === false ? 0 : (options.recent?.ms ?? 30_000);
  const recentMaxBytes = options.recent === false ? 0 : (options.recent?.maxBytes ?? 16 * 1024 * 1024);
  const recordMs = options.recordMs ?? 30_000;
  const causes = options.cause === false ? undefined : new AsyncLocalStorage<number>();
  const slowWriteMs = options.wire === false ? Infinity : (options.wire?.slowMs ?? 50);
  const budget = options.budget === false ? undefined : {
    maxCpu: options.budget?.maxCpu ?? 0.03,
    windowMs: options.budget?.windowMs ?? 5_000,
    holdMs: options.budget?.holdMs ?? 30_000,
  };
  // Connexions engine.io déjà suivies (une connexion porte un socket par namespace).
  const wired = new WeakSet<object>();
  const unwritten = new WeakMap<object, () => number>();
  let wireStats = { delayed: 0, maxWaitMs: 0, unsent: 0 };
  // Horloge grossière (10 ms) pour l'écriture sur le réseau : appelée à chaque paquet, Date.now()
  // y coûterait plus que la précision n'apporte (seuil par défaut : 50 ms).
  let coarseNow = Date.now();
  let inSeq = 0;
  // Fonctions coupées par le plafond de coût (voir « Plafond de coût »).
  let causeOn = causes !== undefined;
  let wireOn = slowWriteMs !== Infinity;
  /** Branchements « écrit sur le réseau » de chaque connexion, pour les couper et les rétablir. */
  const wireLinks = new Set<{ on(): void; off(): void }>();
  /** Ajoute le lien vers le message entrant en cours de traitement, s'il y en a un. */
  const withCause = (e: ObsEvent): ObsEvent => {
    const c = causeOn ? causes?.getStore() : undefined;
    if (c !== undefined) (e as { cause?: number }).cause = c;
    return e;
  };
  const watchErrors = options.triggers?.errors !== false;
  const maxMessageBytes = options.triggers?.maxMessageBytes === false ? Infinity : (options.triggers?.maxMessageBytes ?? 512 * 1024);
  const burst = options.triggers?.disconnectBurst === false ? undefined : {
    windowMs: options.triggers?.disconnectBurst?.windowMs ?? 5_000,
    min: options.triggers?.disconnectBurst?.min ?? 20,
    ratio: options.triggers?.disconnectBurst?.ratio ?? 0.1,
  };
  const agent: AgentInfo = { id: options.id ?? `${hostname()}:${process.pid}`, host: hostname(), pid: process.pid, lib: "socket.io" };
  const clearGroups = options.groupNames === "clear";
  const groupSalt = randomBytes(16);
  const groupCache = new Map<string, string>();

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
  const stats = { events: 0, dropped: 0, batchesSent: 0, batchesFailed: 0, triggers: 0, triggersSuppressed: 0 };
  const cleanups: (() => void)[] = [];
  const observed = new Map<string, NamespaceLike>();

  let stopped = false;
  let detail = fixedDetail;
  let collectorDetail = false;
  // Enregistrement en cours après un déclenchement : détail envoyé jusqu'à cette date.
  let recordingUntil = 0;
  let triggersInRecording = 0;

  /* ----- Tampon des dernières secondes (veille) ----- */

  let ring: ObsEvent[] = [];
  let ringStart = 0;
  let ringBytes = 0;

  const forget = (until: number) => {
    while (ringStart < ring.length && (ringBytes > recentMaxBytes || ring[ringStart].t < until)) {
      ringBytes -= eventCost(ring[ringStart]);
      ring[ringStart++] = undefined as unknown as ObsEvent;
    }
    // Compactage amorti : la tête du tableau est libérée par moitié.
    if (ringStart > 1024 && ringStart * 2 > ring.length) {
      ring = ring.slice(ringStart);
      ringStart = 0;
    }
  };

  const remember = (e: ObsEvent) => {
    ring.push(e);
    ringBytes += eventCost(e);
    forget(e.t - recentMs);
  };

  const takeRecent = (now: number): ObsEvent[] => {
    forget(now - recentMs);
    const out = ringStart === 0 ? ring : ring.slice(ringStart);
    ring = [];
    ringStart = 0;
    ringBytes = 0;
    return out;
  };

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
    if (budget) {
      counters.load = { cpu: Math.round(lastLoad * 10_000) / 100 };
      const shed = shedList();
      if (shed.length) counters.load.shed = shed;
    }
    if (slowWriteMs !== Infinity) {
      counters.wire = wireStats;
      wireStats = { delayed: 0, maxWaitMs: 0, unsent: 0 };
    }
    byDir = { in: new Map(), out: new Map(), bcast: new Map() };
    typeCount = 0;
    countersFrom = now;
    return counters;
  };

  const push = (e: ObsEvent) => {
    if (stopped) return;
    stats.events++;
    if (e.k === "in") count("in", e.ev ?? UNNAMED, e.bytes, 0);
    else if (e.k === "out") count("out", e.ev ?? UNNAMED, e.bytes, 1);
    else if (e.k === "bcast") count("bcast", e.ev ?? UNNAMED, e.bytes, e.n);
    if (!detail) {
      // Veille : seuls les compteurs partent ; le détail reste quelques secondes en mémoire.
      if (recentMs > 0) remember(e);
    } else if (buffer.length >= maxBuffer) {
      dropped++;
      stats.dropped++;
    } else {
      buffer.push(e);
    }
    if ((e.k === "in" || e.k === "out" || e.k === "bcast") && e.bytes > maxMessageBytes) {
      fire("anomaly", `message trop gros : ${e.k} « ${e.ev ?? UNNAMED} », ${e.bytes} octets estimés`);
    }
  };

  /* ----- Déclenchement d'un enregistrement ----- */

  /**
   * Envoie les dernières secondes gardées en mémoire, puis le détail pendant recordMs.
   * `sync` : le processus va s'arrêter (exception non captée) ; envoi synchrone, au mieux.
   */
  const fire = (source: TriggerSource, reason: string, sync = false) => {
    if (stopped) return;
    const now = Date.now();
    const e: ObsEvent = { k: "trigger", t: now, source, reason: clip(reason, MAX_REASON_LENGTH) };
    if (now < recordingUntil) {
      // Déjà en enregistrement : le déclenchement est noté, sans recommencer (nombre plafonné).
      if (triggersInRecording++ < MAX_TRIGGERS_PER_RECORDING) push(e);
      else stats.triggersSuppressed++;
      if (sync) sendNowSync();
      return;
    }
    stats.triggers++;
    triggersInRecording = 1;
    recordingUntil = now + recordMs;
    if (!detail) {
      const history = takeRecent(now);
      history.push(e);
      // Le tampon peut encore contenir la fin d'un enregistrement précédent (plus ancienne).
      buffer = buffer.length ? buffer.concat(history) : history;
      setDetail(true);
    } else {
      push(e);
    }
    if (sync) sendNowSync();
    else void flush();
  };

  /** Envoi synchrone de tout le tampon, au moment d'un arrêt du processus. */
  const sendNowSync = () => {
    try {
      const batch: Batch = {
        v: 1, agent, seq: seq++, t: Date.now(), mode: "detail", dropped, events: buffer,
      };
      buffer = [];
      dropped = 0;
      if (options.transport) void Promise.resolve(options.transport(batch)).catch(() => {});
      else http!.sendSync(batch);
    } catch {
      /* au mieux */
    }
  };

  const onCrash: CrashHandler = (err, origin) => {
    try {
      // Le jeu a son propre écouteur uncaughtException : le processus continue, envoi normal.
      const exits = process.listenerCount("uncaughtException") === 0;
      fire(origin === "unhandledRejection" ? "rejection" : "error", describeError(err), exits);
    } catch {
      /* ne jamais gêner l'arrêt du processus */
    }
  };
  cleanups.push(addProcessHandlers(watchErrors ? onCrash : undefined, (reason) => fire("game", reason)));

  /* ----- Rafale de déconnexions anormales ----- */

  let abnormal: number[] = [];
  const onDisconnectReason = (reason: string) => {
    if (!burst || !ABNORMAL_DISCONNECT.has(reason)) return;
    const now = Date.now();
    abnormal.push(now);
    if (abnormal.length > 1 && abnormal[0] < now - burst.windowMs) abnormal = abnormal.filter((t) => t >= now - burst.windowMs);
    if (abnormal.length < burst.min) return;
    let players = 0;
    for (const nsp of observed.values()) players += nsp.sockets.size;
    if (abnormal.length < burst.ratio * (players + abnormal.length)) return;
    const n = abnormal.length;
    abnormal = [];
    fire("anomaly", `rafale de déconnexions : ${n} en ${burst.windowMs / 1000} s (${reason})`);
  };

  /* ----- Plafond de coût ----- */

  // Le module mesure le temps passé dans ses écouteurs sur un appel sur SAMPLE_EVERY (deux lectures
  // d'horloge par appel mesuré), et en entier celui de la préparation des lots (peu nombreux).
  // Ce qui n'est pas mesuré : le coût du lien cause → effet réparti dans les promesses du jeu
  // (AsyncLocalStorage), l'appel des écouteurs par les EventEmitter, l'écriture sur la socket HTTP.
  let calls = 0;
  let sampledCalls = 0;
  let sampledMs = 0;
  let directMs = 0;
  let loadFrom = performance.now();
  let loadSlots: { ms: number; dur: number }[] = [];
  let lastLoad = 0;
  let shedLevel = 0;
  let lastShedChange = -Infinity;
  let lastRestore = -Infinity;
  let holdMs = budget?.holdMs ?? 0;

  const shedList = (): Shed[] => SHED_ORDER.slice(0, shedLevel).filter((f) => (f === "cause" ? causes !== undefined : slowWriteMs !== Infinity));

  /** Coupe (true) ou rétablit (false) une fonction coûteuse. */
  const applyShed = (feature: Shed, off: boolean) => {
    if (feature === "cause" && causes) {
      causeOn = !off;
      // Sans contexte actif, AsyncLocalStorage ne suit plus les promesses (rétabli par run()).
      if (off) causes.disable();
    } else if (feature === "wire" && slowWriteMs !== Infinity) {
      wireOn = !off;
      for (const link of wireLinks) off ? link.off() : link.on();
      setWireClock(!off);
    }
  };

  /** Appelé environ une fois par seconde : estime le coût et coupe ou rétablit. */
  const evaluateLoad = () => {
    if (!budget) return;
    const now = performance.now();
    const ms = (sampledCalls > 0 ? (sampledMs / sampledCalls) * calls : 0) + directMs;
    calls = sampledCalls = 0;
    sampledMs = directMs = 0;
    loadSlots.push({ ms, dur: now - loadFrom });
    loadFrom = now;
    let total = 0;
    let span = 0;
    for (let i = loadSlots.length - 1; i >= 0; i--) {
      total += loadSlots[i].ms;
      span += loadSlots[i].dur;
      if (span >= budget.windowMs) {
        loadSlots = loadSlots.slice(i);
        break;
      }
    }
    if (span <= 0) return;
    lastLoad = total / span;
    // Fenêtre incomplète (démarrage, ou juste après un changement) : on attend.
    if (span < budget.windowMs) return;
    if (lastLoad > budget.maxCpu && shedLevel < SHED_ORDER.length) {
      // Rechute peu après un rétablissement : on attendra plus longtemps la prochaine fois.
      if (now - lastRestore < holdMs + budget.windowMs) holdMs = Math.min(holdMs * 2, MAX_HOLD_MS);
      applyShed(SHED_ORDER[shedLevel++], true);
      lastShedChange = now;
      loadSlots = [];
    } else if (shedLevel > 0 && lastLoad < budget.maxCpu / 2 && now - lastShedChange >= holdMs) {
      applyShed(SHED_ORDER[--shedLevel], false);
      lastShedChange = lastRestore = now;
      loadSlots = [];
    }
  };

  /** Mesure un appel sur SAMPLE_EVERY de l'écouteur. */
  const timed = <F extends AnyFn>(fn: F): F => {
    if (!budget) return fn;
    return ((...args: any[]) => {
      if ((++calls & (SAMPLE_EVERY - 1)) !== 0) return fn(...args);
      const t0 = performance.now();
      try {
        return fn(...args);
      } finally {
        // Un appel mesuré compte pour SAMPLE_EVERY : une pause du ramasse-miettes tombée dedans
        // serait multipliée d'autant. Un écouteur du module prend quelques microsecondes : on borne.
        sampledMs += Math.min(performance.now() - t0, MAX_SAMPLE_MS);
        sampledCalls++;
      }
    }) as F;
  };

  /**
   * Enveloppe un écouteur posé sur le jeu : une erreur du module ne remonte jamais au jeu.
   * Son coût est mesuré pour le plafond.
   */
  const safe = <F extends AnyFn>(fn: F): F =>
    timed(((...args: any[]) => {
      try {
        fn(...args);
      } catch {
        /* le module ne doit jamais casser le jeu */
      }
    }) as F);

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

  /**
   * Nom d'une room dans le format : un id de socket connecté (room personnelle) désigne un client
   * et reste tel quel ; un vrai groupe est anonymisé, sauf groupNames: "clear".
   */
  const groupName = (nsp: NamespaceLike, room: unknown): string => {
    const name = String(room);
    if (clearGroups || nsp.sockets.has(name)) return name;
    let hashed = groupCache.get(name);
    if (hashed === undefined) {
      if (groupCache.size >= 10_000) groupCache.clear();
      hashed = "g-" + createHmac("sha256", groupSalt).update(name).digest("hex").slice(0, 12);
      groupCache.set(name, hashed);
    }
    return hashed;
  };

  const watchNamespace = (nsp: NamespaceLike) => {
    if (observed.has(nsp.name)) return;
    observed.set(nsp.name, nsp);
    const ns = nsp.name;

    const group = (room: unknown) => groupName(nsp, room);

    // Profondeur de diffusion en cours : pendant une diffusion, l'adaptateur appelle les
    // écouteurs sortants de chaque destinataire. On les ignore, la diffusion compte pour un.
    let broadcasting = 0;

    const attachSocket = (socket: SocketLike) => {
      const connected: Extract<ObsEvent, { k: "connect" }> = { k: "connect", t: Date.now(), ns, sid: socket.id };
      push(connected);
      // Le module est branché avant les gestionnaires du jeu : le nom du joueur
      // (socket.data.name…) n'est connu qu'après eux. On le lit juste après.
      if (options.label) queueMicrotask(() => { connected.label = safeLabel(socket); });

      // Message entrant en attente de dispatch() : posé par onIn, repris juste après par dispatch.
      let pending: number | undefined;
      const onIn: AnyFn = safe((event: string, ...args: unknown[]) => {
        const e: ObsEvent = { k: "in", t: Date.now(), ns, sid: socket.id, ev: evName(event), bytes: sizeOf([event, ...args]) };
        if (causeOn) pending = e.id = ++inSeq;
        push(e);
      });
      socket.onAny(onIn);

      // Socket.IO appelle les écouteurs onAny puis dispatch(), qui exécute les gestionnaires du jeu
      // au tick suivant. En exécutant dispatch() dans le contexte du message, tout ce que ses
      // gestionnaires envoient (même après un await) porte son id.
      const originalDispatch = socket.dispatch;
      if (causes && typeof originalDispatch === "function") {
        const store = causes;
        const dispatch = function (this: SocketLike, ...args: [unknown[]]) {
          const id = pending;
          pending = undefined;
          if (id === undefined) return originalDispatch.apply(this, args);
          return store.run(id, () => originalDispatch.apply(this, args));
        };
        socket.dispatch = dispatch;
        cleanups.push(() => {
          if (socket.dispatch === dispatch) socket.dispatch = originalDispatch;
        });
      }

      const onOut: AnyFn = safe((event: string, ...args: unknown[]) => {
        if (broadcasting > 0) return;
        push(withCause({ k: "out", t: Date.now(), ns, sid: socket.id, ev: evName(event), bytes: sizeOf([event, ...args]) }));
      });
      socket.onAnyOutgoing?.(onOut);

      // Écriture sur le réseau. engine.io met chaque paquet dans la file de la connexion
      // (« packetCreate »), la vide vers le transport dès qu'il est libre (« flush »), et le
      // transport signale « drain » quand le lot est écrit (rappel de ws.send : données acceptées
      // par le système). Un lot qui met du temps entre sa mise en file et « drain » signale un
      // client lent ou un réseau saturé.
      const conn = slowWriteMs !== Infinity ? socket.conn : undefined;
      let wireLink: { on(): void; off(): void } | undefined;
      if (conn && typeof conn.on === "function" && !wired.has(conn)) {
        wired.add(conn);
        // Appelés pour chaque paquet : nombres seulement (pas d'objet alloué), horloge grossière.
        let queuedSince = -1; // premier paquet mis en file pendant que le transport était occupé
        let sendingSince = -1; // lot passé au transport, en attente de « drain »
        let sendingPackets = 0;
        const onPacket: AnyFn = timed(() => {
          if (queuedSince < 0 && conn.transport && !conn.transport.writable) queuedSince = coarseNow;
        });
        const onFlush: AnyFn = timed((wbuf: unknown[]) => {
          sendingSince = queuedSince >= 0 ? queuedSince : coarseNow;
          sendingPackets = Array.isArray(wbuf) ? wbuf.length : 0;
          queuedSince = -1;
        });
        const onDrain: AnyFn = safe(() => {
          if (sendingSince < 0) return;
          const waitMs = coarseNow - sendingSince;
          const packets = sendingPackets;
          sendingSince = -1;
          sendingPackets = 0;
          if (waitMs < slowWriteMs) return;
          const now = Date.now();
          wireStats.delayed++;
          if (waitMs > wireStats.maxWaitMs) wireStats.maxWaitMs = waitMs;
          push({ k: "wire", t: now, ns, sid: socket.id, packets, waitMs });
        });
        // Le transport change lors d'un passage de polling à WebSocket (« upgrade »).
        let transport: (ConnLike["transport"] & { on?: ConnLike["on"]; off?: ConnLike["off"] }) | undefined;
        const onUpgrade: AnyFn = safe((next: typeof transport) => {
          transport?.off?.("drain", onDrain);
          transport = next;
          transport?.on?.("drain", onDrain);
        });
        // Branché ou débranché par le plafond de coût (un écouteur appelé à chaque paquet coûte
        // surtout par son appel : on le retire plutôt que de le laisser ne rien faire).
        let linked = false;
        const link = {
          on() {
            if (linked) return;
            linked = true;
            transport = conn.transport as typeof transport;
            transport?.on?.("drain", onDrain);
            conn.on("packetCreate", onPacket);
            conn.on("flush", onFlush);
            conn.on("upgrade", onUpgrade);
          },
          off() {
            if (!linked) return;
            linked = false;
            conn.off?.("packetCreate", onPacket);
            conn.off?.("flush", onFlush);
            conn.off?.("upgrade", onUpgrade);
            transport?.off?.("drain", onDrain);
            transport = undefined;
            queuedSince = sendingSince = -1;
            sendingPackets = 0;
          },
        };
        wireLink = link;
        wireLinks.add(link);
        if (wireOn) link.on();
        cleanups.push(() => {
          link.off();
          wireLinks.delete(link);
        });
        // Paquets jamais écrits : encore en file, ou passés au transport sans « drain ».
        unwritten.set(conn, () => (Array.isArray(conn.writeBuffer) ? conn.writeBuffer.length : 0) + sendingPackets);
      }

      socket.on("disconnect", safe((reason: unknown) => {
        const e: ObsEvent = { k: "disconnect", t: Date.now(), ns, sid: socket.id, reason: String(reason) };
        // engine.io garde la file d'envoi jusqu'au tick suivant la fermeture : ce qui y reste,
        // plus le lot passé au transport sans confirmation, n'a jamais été écrit sur le réseau.
        const count = conn ? unwritten.get(conn) : undefined;
        const unsent = count ? count() : 0;
        if (unsent > 0) {
          e.unsent = unsent;
          wireStats.unsent += unsent;
        }
        push(e);
        onDisconnectReason(String(reason));
        if (wireLink) {
          wireLinks.delete(wireLink);
          wireLink.off();
        }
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
      push(withCause({
        k: "bcast",
        t: Date.now(),
        ns,
        from: inferSender(except, nsp),
        groups: [...rooms].map(group),
        except: [...except].map(group),
        ev: evName(data[0] ?? ""),
        bytes: sizeOf(data),
        n: countRecipients(adapter, rooms, except),
      }));
    };

    const recordTimed = timed(record);

    /** Branche le module sur un adaptateur ; renvoie de quoi le débrancher. */
    const instrumentAdapter = (adapter: AdapterLike): (() => void) => {
      const undo: (() => void)[] = [];

      // Entrées et sorties de room (la room personnelle de chaque socket est ignorée).
      const onJoin: AnyFn = safe((room: string, sid: string) => {
        if (room !== sid) push(withCause({ k: "join", t: Date.now(), ns, sid, group: group(room) }));
      });
      const onLeave: AnyFn = safe((room: string, sid: string) => {
        if (room !== sid) push(withCause({ k: "leave", t: Date.now(), ns, sid, group: group(room) }));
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
            recordTimed(adapter, packet, opts);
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
          groups: [...s.rooms].filter((r) => r !== s.id).map((r) => groupName(nsp, r)),
        })),
      };
    }
    return { t: Date.now(), namespaces };
  };

  const flush = async () => {
    if (inFlight) return; // un seul envoi à la fois ; le tampon continue de se remplir
    const started = budget ? performance.now() : 0;
    const now = Date.now();
    updateDetail(now);
    const countersDue = now - lastCountersSent >= countersIntervalMs;
    // L'instantané (liste des joueurs et de leurs groupes) ne part qu'en mode détail.
    const scheduled = detail && now - lastSnapshot >= snapshotIntervalMs;
    const forced = detail && !scheduled && snapshotWanted && now - lastForcedSnapshot >= minSnapshotIntervalMs;
    const needSnapshot = scheduled || forced;
    if (!detail && !countersDue) return; // veille : un lot par fenêtre de compteurs
    if (buffer.length === 0 && dropped === 0 && !needSnapshot && !countersDue) return;

    // Après un déclenchement, le tampon peut contenir des dizaines de milliers d'événements :
    // envoi par morceaux pour ne pas bloquer la boucle du jeu sur un seul gros JSON.
    let events = buffer;
    if (buffer.length > MAX_BATCH_EVENTS) {
      events = buffer.slice(0, MAX_BATCH_EVENTS);
      buffer = buffer.slice(MAX_BATCH_EVENTS);
    } else {
      buffer = [];
    }
    const batch: Batch = { v: 1, agent, seq: seq++, t: now, mode: detail ? "detail" : "watch", dropped, events };
    if (countersDue) {
      evaluateLoad();
      batch.counters = takeCounters(now);
      lastCountersSent = now;
    }
    if (needSnapshot) {
      batch.snapshot = snapshot();
      lastSnapshot = now;
      snapshotWanted = false;
      if (forced) lastForcedSnapshot = now;
    }
    dropped = 0;
    inFlight = true;
    try {
      const sending = send(batch);
      // Préparation du lot et sérialisation (synchrone dans l'envoi HTTP) : comptées en entier.
      if (budget) directMs += performance.now() - started;
      const reply = await sending;
      stats.batchesSent++;
      // Collecteur redémarré ou lancé en retard : il demande l'état complet.
      if (reply && reply.snapshot) snapshotWanted = true;
      collectorDetail = !!(reply && reply.detail);
      updateDetail(Date.now());
      if (reply && typeof reply.trigger === "string") fire("collector", reply.trigger);
    } catch {
      // Collecteur absent ou lent : le lot est perdu et compté dans le suivant.
      stats.batchesFailed++;
      dropped += batch.dropped + batch.events.length;
      stats.dropped += batch.events.length;
      snapshotWanted = true; // renvoyer un instantané dès que le collecteur revient
      collectorDetail = false; // sans collecteur, personne ne regarde
      updateDetail(Date.now());
    } finally {
      inFlight = false;
    }
  };

  const updateDetail = (now: number) => setDetail(fixedDetail || collectorDetail || now < recordingUntil);

  /** Passage veille ↔ détail. En entrant en détail, le collecteur a besoin de l'état complet. */
  const setDetail = (next: boolean) => {
    if (next === detail) return;
    detail = next;
    // En revenant en veille, ce qui reste en tampon (fin d'un enregistrement) part au lot suivant.
    if (next) {
      snapshotWanted = true;
      // En détail, tout part au collecteur (qui garde sa boîte noire) : le tampon des dernières
      // secondes ne sert plus et garderait inutilement plusieurs Mo. Un déclenchement l'a déjà vidé.
      ring = [];
      ringStart = 0;
      ringBytes = 0;
    }
  };

  const timer = setInterval(() => void flush(), flushIntervalMs);
  timer.unref();
  let clock: ReturnType<typeof setInterval> | undefined;
  function setWireClock(on: boolean) {
    if (on && !clock) {
      coarseNow = Date.now();
      clock = setInterval(() => { coarseNow = Date.now(); }, 10);
      clock.unref();
    } else if (!on && clock) {
      clearInterval(clock);
      clock = undefined;
    }
  }
  if (slowWriteMs !== Infinity) setWireClock(true);
  cleanups.push(() => setWireClock(false));

  const observer: Observer = {
    stats: () => ({
      ...stats,
      buffered: buffer.length,
      mode: detail ? "detail" : "watch",
      recent: ring.length - ringStart,
      recentBytes: ringBytes,
      cpu: Math.round(lastLoad * 10_000) / 100,
      shed: shedList(),
    }),
    flush,
    trigger: (reason, source = "game") => {
      try {
        fire(source, String(reason));
      } catch {
        /* ne jamais casser le jeu */
      }
    },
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

  /**
   * Envoi synchrone, réservé à l'arrêt du processus sur une exception non captée : un envoi
   * asynchrone n'aurait pas le temps d'aboutir. Un petit processus Node fait la requête ;
   * l'arrêt du jeu est retardé d'au plus SYNC_TIMEOUT_MS. NODE_OPTIONS est vidé pour que
   * l'enfant ne charge pas le module à son tour.
   */
  const sendSync = (batch: Batch) => {
    execFileSync(process.execPath, ["-e", SYNC_SENDER, url, JSON.stringify(headers)], {
      input: JSON.stringify(batch),
      timeout: SYNC_TIMEOUT_MS,
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env, NODE_OPTIONS: "" },
      windowsHide: true,
    });
  };

  return { send, sendSync, close: () => agent.destroy() };
}

/* ---------- Utilitaires ---------- */

/** Libellé regroupant les types d'événement au-delà du plafond. */
const OTHER = "(autre)";
/** Libellé des messages sans nom d'événement (WebSocket brut, sources futures). */
const UNNAMED = "(sans nom)";
/** Longueur maximale d'un nom d'événement (il vient du client). */
const MAX_EV_LENGTH = 100;

/** Ordre de coupure des fonctions quand le module dépasse son plafond de coût. */
const SHED_ORDER: readonly Shed[] = ["wire", "cause"];
/** Un appel d'écouteur mesuré sur SAMPLE_EVERY (puissance de 2). */
const SAMPLE_EVERY = 32;
/** Durée maximale retenue pour un appel mesuré (ms). */
const MAX_SAMPLE_MS = 0.2;
/** Attente maximale avant de rétablir une fonction coupée. */
const MAX_HOLD_MS = 10 * 60_000;

/** Lots plus gros envoyés en plusieurs fois (après un déclenchement). */
const MAX_BATCH_EVENTS = 5_000;
const MAX_REASON_LENGTH = 200;
const MAX_TRIGGERS_PER_RECORDING = 100;
const SYNC_TIMEOUT_MS = 2_000;
/** Raisons de déconnexion de Socket.IO qui ne viennent ni du client ni du serveur volontairement. */
const ABNORMAL_DISCONNECT = new Set(["ping timeout", "transport close", "transport error", "parse error"]);

/** Script du processus enfant de l'envoi synchrone : lit le lot sur l'entrée standard et le poste. */
const SYNC_SENDER = `
const [url, headers] = process.argv.slice(1);
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const body = Buffer.concat(chunks);
  const target = new URL(url);
  const lib = require(target.protocol === "https:" ? "node:https" : "node:http");
  const req = lib.request(target, { method: "POST", headers: { "content-type": "application/json", "content-length": body.length, ...JSON.parse(headers) } },
    (res) => { res.resume(); res.on("end", () => process.exit(0)); });
  req.on("error", () => process.exit(1));
  req.end(body);
});`;

/**
 * Empreinte mémoire estimée d'un événement (objet, chaînes), pour borner le tampon en octets.
 * Calée au banc d'essai : ~12 Mo de tas pour 63 000 événements (≈ 200 octets chacun).
 */
function eventCost(e: ObsEvent): number {
  return e.k === "bcast" ? 220 + (e.groups.length + e.except.length) * 40 : 180;
}

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) : s;
}

/** Nom et message d'une erreur ; jamais la valeur d'un rejet qui n'est pas une erreur (données possibles). */
function describeError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return `valeur rejetée (${err === null ? "null" : typeof err})`;
}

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
