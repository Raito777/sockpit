/**
 * Générateur de fausses données au format v1 : un faux jeu (joueurs, groupes, déplacements,
 * chat, ping, changements de groupe, équipes réparties sur plusieurs groupes, boucle de jeu,
 * clients lents, déconnexions) qui produit
 * les lots qu'enverrait le module en mode détail, toutes les 100 ms.
 *
 * Sert à construire la page avant que le collecteur existe (étape 4), et aux tests.
 * Déterministe : même graine, mêmes lots (l'horloge est passée à chaque appel).
 */

import type { Batch, Counters, ObsEvent, Snapshot, TriggerSource, TypeCounter } from "@sockpit/protocol";

export interface Scenario {
  /** nombre de joueurs connectés en régime établi */
  players: number;
  /** nombre de groupes (rooms) */
  groups: number;
  /** messages par seconde et par joueur (déplacements surtout) */
  rate?: number;
  /** graine du générateur pseudo-aléatoire */
  seed?: number;
  /** équipes : rooms transversales (un joueur sur trois en fait partie, en plus de son groupe de jeu) */
  parties?: number;
  /** une room privée par joueur (sa « boîte aux lettres ») ; une partie des messages de chat y sont envoyés */
  privateRooms?: boolean;
}

export const SMALL: Scenario = { players: 20, groups: 4, parties: 2 };
export const LARGE: Scenario = { players: 1_000, groups: 100, parties: 15 };
/** Un salon commun à tous les joueurs et une room privée par joueur (messages privés). */
export const LOBBY: Scenario = { players: 50, groups: 1, privateRooms: true };

/** Générateur pseudo-aléatoire rapide et reproductible (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Player {
  sid: string;
  label: string;
  group: number;
  /** équipe (room transversale, en plus du groupe de jeu), ou -1 */
  party: number;
  /** room privée du joueur, si le scénario en donne */
  inbox?: string;
  /** client lent : ses écritures sur le réseau attendent */
  slow: boolean;
}

const NS = "/";
const TICK_MS = 100;

export class FakeGame {
  readonly agent = { id: "faux-jeu:4242", host: "faux-jeu", pid: 4242, lib: "socket.io" };
  private readonly random: () => number;
  private readonly rate: number;
  private readonly groupNames: string[];
  /** équipes : rooms qui regroupent des joueurs de plusieurs groupes de jeu */
  private readonly partyNames: string[];
  private players = new Map<string, Player>();
  /** joueurs par groupe */
  private count: number[];
  private seq = 0;
  private inSeq = 0;
  private sidSeq = 0;
  private last = -1;
  private lastSnapshot = -Infinity;
  private lastCounters = -1;
  private lastGameTick = -1;
  private window: ObsEvent[] = [];
  private pendingTrigger: { source: TriggerSource; reason: string } | undefined;

  constructor(readonly scenario: Scenario) {
    this.random = rng(scenario.seed ?? 42);
    this.rate = scenario.rate ?? 1;
    this.groupNames = Array.from({ length: scenario.groups }, (_, i) => anonymousGroup(i));
    this.partyNames = Array.from({ length: scenario.parties ?? 0 }, (_, i) => anonymousGroup(scenario.groups + i));
    this.count = new Array(scenario.groups).fill(0);
  }

  /** Déclenchement au prochain lot (bouton « enregistrer », erreur simulée). */
  trigger(reason: string, source: TriggerSource = "collector") {
    this.pendingTrigger = { source, reason };
  }

  /** Clients connectés et leur groupe (pour la carte et les tests). */
  state(): { sid: string; label: string; group: string }[] {
    return [...this.players.values()].map((p) => ({ sid: p.sid, label: p.label, group: this.groupNames[p.group] }));
  }

  /**
   * Produit le lot des 100 ms écoulées jusqu'à `now`. Le premier appel connecte tous les joueurs.
   */
  next(now: number): Batch {
    const from = this.last < 0 ? now - TICK_MS : this.last;
    this.last = now;
    const events: ObsEvent[] = [];
    const at = () => Math.round(from + this.random() * (now - from));

    if (this.players.size === 0) {
      for (let i = 0; i < this.scenario.players; i++) this.connect(events, now - TICK_MS + (i * TICK_MS) / this.scenario.players);
    }

    const span = (now - from) / 1000;
    for (const p of [...this.players.values()]) {
      // Nombre de messages du joueur sur la tranche (loi de Poisson approchée).
      let k = 0;
      const expected = this.rate * span;
      for (let r = this.random(); r < expected && k < 5; r += this.random()) k++;
      for (let i = 0; i < k; i++) this.play(events, p, at());
      // Départ rare (transport coupé, délai de ping dépassé) remplacé par un nouveau joueur.
      if (this.random() < 0.0004 * span * 10) {
        const t = at();
        const unsent = p.slow && this.random() < 0.5 ? 1 + Math.floor(this.random() * 6) : undefined;
        events.push({ k: "leave", t, ns: NS, sid: p.sid, group: this.groupNames[p.group] });
        if (p.party >= 0) events.push({ k: "leave", t, ns: NS, sid: p.sid, group: this.partyNames[p.party] });
        if (p.inbox) events.push({ k: "leave", t, ns: NS, sid: p.sid, group: p.inbox });
        events.push({ k: "disconnect", t, ns: NS, sid: p.sid, reason: this.random() < 0.5 ? "transport close" : "ping timeout", ...(unsent ? { unsent } : {}) });
        this.players.delete(p.sid);
        this.count[p.group]--;
        this.connect(events, t + 1);
      }
    }

    // Boucle de jeu : un tick par groupe et par seconde, sans cause.
    const second = Math.floor(now / 1000);
    if (second !== this.lastGameTick) {
      this.lastGameTick = second;
      for (let g = 0; g < this.scenario.groups; g++) {
        const n = this.members(g);
        if (n > 0) events.push({ k: "bcast", t: second * 1000, ns: NS, from: "server", groups: [this.groupNames[g]], except: [], ev: "tick", bytes: 38, n });
      }
    }

    if (this.pendingTrigger) {
      events.push({ k: "trigger", t: now, ...this.pendingTrigger });
      this.pendingTrigger = undefined;
    }

    events.sort((a, b) => a.t - b.t);
    this.window.push(...events);

    const batch: Batch = { v: 1, agent: this.agent, seq: this.seq++, t: now, mode: "detail", dropped: 0, events };
    if (now - this.lastSnapshot >= 10_000) {
      batch.snapshot = this.snapshot(now);
      this.lastSnapshot = now;
    }
    if (this.lastCounters < 0) this.lastCounters = from;
    if (now - this.lastCounters >= 1_000) {
      batch.counters = this.counters(this.lastCounters, now);
      this.lastCounters = now;
      this.window = [];
    }
    return batch;
  }

  private connect(events: ObsEvent[], t: number) {
    const n = ++this.sidSeq;
    const p: Player = {
      sid: sidOf(n, this.random),
      label: `joueur-${n}`,
      group: Math.floor(this.random() * this.scenario.groups),
      party: -1,
      // Toujours au moins un client lent (le 3e), pour que les écritures retardées se voient.
      slow: this.random() < 0.03 || n === 3,
    };
    // Un joueur sur trois environ est aussi dans une équipe (room transversale).
    if (this.partyNames.length && this.random() < 0.35) p.party = Math.floor(this.random() * this.partyNames.length);
    if (this.scenario.privateRooms) p.inbox = anonymousGroup(100_000 + n);
    this.players.set(p.sid, p);
    this.count[p.group]++;
    t = Math.round(t);
    events.push({ k: "connect", t, ns: NS, sid: p.sid, label: p.label });
    events.push({ k: "join", t, ns: NS, sid: p.sid, group: this.groupNames[p.group] });
    if (p.party >= 0) events.push({ k: "join", t, ns: NS, sid: p.sid, group: this.partyNames[p.party] });
    if (p.inbox) events.push({ k: "join", t, ns: NS, sid: p.sid, group: p.inbox });
  }

  private partyMembers(party: number): number {
    let n = 0;
    for (const p of this.players.values()) if (p.party === party) n++;
    return n;
  }

  private members(group: number): number {
    return this.count[group];
  }

  /** Un message du joueur et ce que le serveur en fait. */
  private play(events: ObsEvent[], p: Player, t: number) {
    const id = ++this.inSeq;
    const group = this.groupNames[p.group];
    const r = this.random();
    if (r < 0.9) {
      events.push({ k: "in", t, ns: NS, sid: p.sid, ev: "move", bytes: 24 + Math.floor(this.random() * 8), id });
      events.push({ k: "bcast", t, ns: NS, from: p.sid, groups: [group], except: [p.sid], ev: "state", bytes: 62, n: Math.max(0, this.members(p.group) - 1), cause: id });
    } else if (r < 0.95 && p.party >= 0 && this.random() < 0.5) {
      // Message d'équipe : diffusé à la room de l'équipe, répartie sur plusieurs groupes de jeu.
      const bytes = 20 + Math.floor(this.random() * 80);
      events.push({ k: "in", t, ns: NS, sid: p.sid, ev: "team-chat", bytes, id });
      events.push({ k: "bcast", t: t + 1, ns: NS, from: "server", groups: [this.partyNames[p.party]], except: [], ev: "team-chat", bytes: bytes + 18, n: this.partyMembers(p.party), cause: id });
    } else if (r < 0.95 && this.scenario.privateRooms && this.random() < 0.5) {
      // Message privé : envoyé à la room privée d'un autre joueur.
      const others = [...this.players.values()];
      const to = others[Math.floor(this.random() * others.length)];
      const bytes = 20 + Math.floor(this.random() * 80);
      events.push({ k: "in", t, ns: NS, sid: p.sid, ev: "whisper", bytes, id });
      if (to.inbox) events.push({ k: "bcast", t: t + 1, ns: NS, from: "server", groups: [to.inbox], except: [], ev: "whisper", bytes: bytes + 18, n: 1, cause: id });
    } else if (r < 0.95) {
      const bytes = 20 + Math.floor(this.random() * 120);
      events.push({ k: "in", t, ns: NS, sid: p.sid, ev: "chat", bytes, id });
      events.push({ k: "bcast", t: t + 1, ns: NS, from: "server", groups: [group], except: [], ev: "chat", bytes: bytes + 18, n: this.members(p.group), cause: id });
    } else if (r < 0.99) {
      events.push({ k: "in", t, ns: NS, sid: p.sid, ev: "ping-me", bytes: 9, id });
      events.push({ k: "out", t, ns: NS, sid: p.sid, ev: "pong-me", bytes: 26, cause: id });
    } else {
      const next = Math.floor(this.random() * this.scenario.groups);
      events.push({ k: "in", t, ns: NS, sid: p.sid, ev: "switch", bytes: 19, id });
      events.push({ k: "leave", t: t + 1, ns: NS, sid: p.sid, group, cause: id });
      this.count[p.group]--;
      p.group = next;
      this.count[next]++;
      events.push({ k: "join", t: t + 1, ns: NS, sid: p.sid, group: this.groupNames[next], cause: id });
      events.push({ k: "out", t: t + 1, ns: NS, sid: p.sid, ev: "switched", bytes: 30, cause: id });
    }
    // Client lent : de temps en temps, ses paquets attendent avant d'être écrits.
    if (p.slow && this.random() < 0.3) {
      events.push({ k: "wire", t: t + 60, ns: NS, sid: p.sid, packets: 1 + Math.floor(this.random() * 8), waitMs: 60 + Math.floor(this.random() * 400) });
    }
  }

  private snapshot(t: number): Snapshot {
    return {
      t,
      namespaces: { [NS]: { sockets: [...this.players.values()].map((p) => ({ sid: p.sid, label: p.label, groups: [this.groupNames[p.group], ...(p.party >= 0 ? [this.partyNames[p.party]] : []), ...(p.inbox ? [p.inbox] : [])] })) } },
    };
  }

  private counters(from: number, to: number): Counters {
    const types = new Map<string, TypeCounter>();
    let delayed = 0;
    let maxWaitMs = 0;
    let unsent = 0;
    for (const e of this.window) {
      if (e.k === "in" || e.k === "out" || e.k === "bcast") {
        const key = `${e.k}:${e.ev ?? "(sans nom)"}`;
        let c = types.get(key);
        if (!c) types.set(key, (c = { dir: e.k, ev: e.ev ?? "(sans nom)", n: 0, bytes: 0, deliveries: 0 }));
        c.n++;
        c.bytes += e.bytes;
        c.deliveries += e.k === "in" ? 0 : e.k === "out" ? 1 : e.n;
      } else if (e.k === "wire") {
        delayed++;
        maxWaitMs = Math.max(maxWaitMs, e.waitMs);
      } else if (e.k === "disconnect") {
        unsent += e.unsent ?? 0;
      }
    }
    const groups = new Set([...this.players.values()].flatMap((p) => [String(p.group), ...(p.party >= 0 ? [`e${p.party}`] : []), ...(p.inbox ? [p.inbox] : [])])).size;
    return {
      from, to, players: this.players.size, groups, types: [...types.values()],
      wire: { delayed, maxWaitMs, unsent },
      load: { cpu: Math.round((1.2 + this.players.size / 800) * 100) / 100 },
    };
  }
}

/** Empreinte de groupe au format du module (`g-` + 12 caractères hexadécimaux). */
function anonymousGroup(i: number): string {
  let h = (i + 1) * 2654435761;
  let s = "";
  for (let k = 0; k < 12; k++) {
    h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
    s += (h & 15).toString(16);
  }
  return `g-${s}`;
}

const SID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/** Identifiant de socket au style de Socket.IO (20 caractères), unique grâce au numéro. */
function sidOf(n: number, random: () => number): string {
  let s = n.toString(36);
  while (s.length < 20) s += SID_CHARS[Math.floor(random() * SID_CHARS.length)];
  return s.slice(0, 20);
}
