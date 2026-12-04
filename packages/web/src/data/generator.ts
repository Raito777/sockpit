/**
 * Fake data generator in format v1: a fake game (players, groups, moves,
 * chat, ping, group changes, teams spread across several groups, game loop,
 * slow clients, disconnections) that produces
 * the batches the module would send in detail mode, every 100 ms.
 *
 * Used to build the page before the collector existed (step 4), and by the tests.
 * Deterministic: same seed, same batches (the clock is passed on each call).
 */

import type { Batch, Counters, ObsEvent, Snapshot, TriggerSource, TypeCounter } from "@sockpit/protocol";

export interface Scenario {
  /** number of connected players in steady state */
  players: number;
  /** number of groups (rooms) */
  groups: number;
  /** messages per second per player (mostly moves) */
  rate?: number;
  /** pseudo-random generator seed */
  seed?: number;
  /** teams: cross-cutting rooms (one player in three is in one, on top of their game group) */
  parties?: number;
  /** one private room per player (their "mailbox"); some chat messages are sent there */
  privateRooms?: boolean;
}

export const SMALL: Scenario = { players: 20, groups: 4, parties: 2 };
export const LARGE: Scenario = { players: 1_000, groups: 100, parties: 15 };
/** 20 rooms of about 10 players, and teams across rooms (the online demo's live game). */
export const ROOMS: Scenario = { players: 200, groups: 20, parties: 4 };
/** A lobby shared by all players and one private room per player (private messages). */
export const LOBBY: Scenario = { players: 50, groups: 1, privateRooms: true };

/** Fast and reproducible pseudo-random generator (mulberry32). */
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
  /** team (cross-cutting room, on top of the game group), or -1 */
  party: number;
  /** the player's private room, if the scenario has them */
  inbox?: string;
  /** slow client: its network writes wait */
  slow: boolean;
  /** client of another version: its `move` is this many bytes larger (see `upgradeClients`) */
  extraBytes?: number;
}

/** What `upgradeClients` does to the server (simulated fault, for the demo and the tests). */
export interface ClientUpgrade {
  /** how much larger the new client's `move` is, in bytes. Default: 17 */
  extraBytes?: number;
  /**
   * the server throws on the `move` of a new client (it expected another shape): an uncaught
   * exception, the move has no effect. The game logs the error and keeps running, so each later
   * move of a new client throws again; the module groups these repeats (one `trigger` with `count`
   * about once a second), like the real one.
   */
  crash?: { reason: string; source?: TriggerSource };
}

const NS = "/";
const TICK_MS = 100;

export class FakeGame {
  readonly agent = { id: "fake-game:4242", host: "fake-game", pid: 4242, lib: "socket.io" };
  private readonly random: () => number;
  private readonly rate: number;
  private readonly groupNames: string[];
  /** teams: rooms that bring together players from several game groups */
  private readonly partyNames: string[];
  private players = new Map<string, Player>();
  /** players per group */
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
  private upgrades: { count: number; options: ClientUpgrade }[] = [];
  private crash: { reason: string; source: TriggerSource } | undefined;
  private crashed = false;
  /** repeats of the crash not sent yet (grouped, like the module does) */
  private repeats = 0;

  constructor(readonly scenario: Scenario) {
    this.random = rng(scenario.seed ?? 42);
    this.rate = scenario.rate ?? 1;
    this.groupNames = Array.from({ length: scenario.groups }, (_, i) => anonymousGroup(i));
    this.partyNames = Array.from({ length: scenario.parties ?? 0 }, (_, i) => anonymousGroup(scenario.groups + i));
    this.count = new Array(scenario.groups).fill(0);
  }

  /** Trigger with the next batch ("record" button, simulated error). */
  trigger(reason: string, source: TriggerSource = "collector") {
    this.pendingTrigger = { source, reason };
  }

  /**
   * `count` players reload the game with a client of another version (disconnect, then connect
   * again as a new player) in the next batch. See `ClientUpgrade`.
   */
  upgradeClients(count: number, options: ClientUpgrade = {}) {
    this.upgrades.push({ count, options });
  }

  /** Connected clients and their group (for the map and the tests). */
  state(): { sid: string; label: string; group: string }[] {
    return [...this.players.values()].map((p) => ({ sid: p.sid, label: p.label, group: this.groupNames[p.group] }));
  }

  /**
   * Produces the batch for the 100 ms elapsed until `now`. The first call connects every player.
   */
  next(now: number): Batch {
    const from = this.last < 0 ? now - TICK_MS : this.last;
    this.last = now;
    const events: ObsEvent[] = [];
    const at = () => Math.round(from + this.random() * (now - from));

    if (this.players.size === 0) {
      for (let i = 0; i < this.scenario.players; i++) this.connect(events, now - TICK_MS + (i * TICK_MS) / this.scenario.players);
    }

    for (const u of this.upgrades.splice(0)) {
      if (u.options.crash) this.crash = { source: "error", ...u.options.crash };
      const old = [...this.players.values()].filter((p) => !p.extraBytes && !p.slow);
      for (let i = 0; i < u.count && old.length; i++) {
        const p = old.splice(Math.floor(this.random() * old.length), 1)[0];
        const t = at();
        this.depart(events, p, t, "transport close");
        this.connect(events, t + 1).extraBytes = u.options.extraBytes ?? 17;
      }
    }

    const span = (now - from) / 1000;
    for (const p of [...this.players.values()]) {
      // Number of messages from the player in the slice (approximate Poisson distribution).
      let k = 0;
      const expected = this.rate * span;
      for (let r = this.random(); r < expected && k < 5; r += this.random()) k++;
      for (let i = 0; i < k; i++) this.play(events, p, at());
      // Rare departure (transport closed, ping timeout) replaced by a new player.
      if (this.random() < 0.0004 * span * 10) {
        const t = at();
        this.depart(events, p, t, this.random() < 0.5 ? "transport close" : "ping timeout");
        this.connect(events, t + 1);
      }
    }

    // Game loop: one tick per group per second, without a cause.
    const second = Math.floor(now / 1000);
    if (second !== this.lastGameTick) {
      this.lastGameTick = second;
      for (let g = 0; g < this.scenario.groups; g++) {
        const n = this.members(g);
        if (n > 0) events.push({ k: "bcast", t: second * 1000, ns: NS, from: "server", groups: [this.groupNames[g]], except: [], ev: "tick", bytes: 38, n });
      }
    }

    // Repeats of the crash: grouped, sent about once a second (with the counters).
    if (this.repeats && now - this.lastCounters >= 1_000) {
      events.push({ k: "trigger", t: now, source: this.crash!.source, reason: this.crash!.reason, ...(this.repeats > 1 ? { count: this.repeats } : {}) });
      this.repeats = 0;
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

  /** The player leaves (its groups, then the server). */
  private depart(events: ObsEvent[], p: Player, t: number, reason: string) {
    const unsent = p.slow && this.random() < 0.5 ? 1 + Math.floor(this.random() * 6) : undefined;
    events.push({ k: "leave", t, ns: NS, sid: p.sid, group: this.groupNames[p.group] });
    if (p.party >= 0) events.push({ k: "leave", t, ns: NS, sid: p.sid, group: this.partyNames[p.party] });
    if (p.inbox) events.push({ k: "leave", t, ns: NS, sid: p.sid, group: p.inbox });
    events.push({ k: "disconnect", t, ns: NS, sid: p.sid, reason, ...(unsent ? { unsent } : {}) });
    this.players.delete(p.sid);
    this.count[p.group]--;
  }

  private connect(events: ObsEvent[], t: number): Player {
    const n = ++this.sidSeq;
    const p: Player = {
      sid: sidOf(n, this.random),
      label: `player-${n}`,
      group: Math.floor(this.random() * this.scenario.groups),
      party: -1,
      // Always at least one slow client (the 3rd), so delayed writes show up.
      slow: this.random() < 0.03 || n === 3,
    };
    // About one player in three is also in a team (cross-cutting room).
    if (this.partyNames.length && this.random() < 0.35) p.party = Math.floor(this.random() * this.partyNames.length);
    if (this.scenario.privateRooms) p.inbox = anonymousGroup(100_000 + n);
    this.players.set(p.sid, p);
    this.count[p.group]++;
    t = Math.round(t);
    events.push({ k: "connect", t, ns: NS, sid: p.sid, label: p.label });
    events.push({ k: "join", t, ns: NS, sid: p.sid, group: this.groupNames[p.group] });
    if (p.party >= 0) events.push({ k: "join", t, ns: NS, sid: p.sid, group: this.partyNames[p.party] });
    if (p.inbox) events.push({ k: "join", t, ns: NS, sid: p.sid, group: p.inbox });
    return p;
  }

  private partyMembers(party: number): number {
    let n = 0;
    for (const p of this.players.values()) if (p.party === party) n++;
    return n;
  }

  private members(group: number): number {
    return this.count[group];
  }

  /** A message from the player and what the server does with it. */
  private play(events: ObsEvent[], p: Player, t: number) {
    const id = ++this.inSeq;
    const group = this.groupNames[p.group];
    const r = this.random();
    if (r < 0.9) {
      events.push({ k: "in", t, ns: NS, sid: p.sid, ev: "move", bytes: 24 + Math.floor(this.random() * 8) + (p.extraBytes ?? 0), id });
      if (p.extraBytes && this.crash) {
        // The handler throws before broadcasting anything: the move has no effect.
        if (this.crashed) this.repeats++;
        else events.push({ k: "trigger", t, source: this.crash.source, reason: this.crash.reason });
        this.crashed = true;
        return;
      }
      events.push({ k: "bcast", t, ns: NS, from: p.sid, groups: [group], except: [p.sid], ev: "state", bytes: 62, n: Math.max(0, this.members(p.group) - 1), cause: id });
    } else if (r < 0.95 && p.party >= 0 && this.random() < 0.5) {
      // Team message: broadcast to the team's room, spread over several game groups.
      const bytes = 20 + Math.floor(this.random() * 80);
      events.push({ k: "in", t, ns: NS, sid: p.sid, ev: "team-chat", bytes, id });
      events.push({ k: "bcast", t: t + 1, ns: NS, from: "server", groups: [this.partyNames[p.party]], except: [], ev: "team-chat", bytes: bytes + 18, n: this.partyMembers(p.party), cause: id });
    } else if (r < 0.95 && this.scenario.privateRooms && this.random() < 0.5) {
      // Private message: sent to another player's private room.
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
    // Slow client: from time to time, its packets wait before being written.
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
        const key = `${e.k}:${e.ev ?? "(unnamed)"}`;
        let c = types.get(key);
        if (!c) types.set(key, (c = { dir: e.k, ev: e.ev ?? "(unnamed)", n: 0, bytes: 0, deliveries: 0 }));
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

/** Group fingerprint in the module's format (`g-` + 12 hexadecimal characters). */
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
/** Socket id in Socket.IO style (20 characters), unique thanks to the number. */
function sidOf(n: number, random: () => number): string {
  let s = n.toString(36);
  while (s.length < 20) s += SID_CHARS[Math.floor(random() * SID_CHARS.length)];
  return s.slice(0, 20);
}
