/**
 * Page-side recording: the events received (sorted by time), volume per second for
 * the timeline, the cause → effect link, and the state of clients and groups.
 *
 * Deliberately outside Vue's reactivity (hundreds of thousands of objects): the page
 * watches a version number incremented with each batch.
 */

import type { Batch, Counters, ObsEvent } from "@sockpit/protocol";

/** Volume of one second. */
export interface Bucket {
  /** client → server messages */
  in: number;
  /** direct sends */
  out: number;
  /** broadcasts (one per send, whatever the number of recipients) */
  bcast: number;
  /** deliveries: 1 per direct send, n per broadcast */
  deliveries: number;
  /** delayed network writes */
  wire: number;
  /** recording triggers */
  trigger: number;
}

export interface ClientState {
  sid: string;
  label?: string;
  groups: Set<string>;
}

/** State of clients and groups at a given time (replayed map). */
export interface MembershipState {
  /** changes when the state changes: the map only redoes its layout in that case */
  key: string;
  clients: Map<string, ClientState>;
}

const MEMBERSHIP = new Set<ObsEvent["k"]>(["connect", "disconnect", "join", "leave"]);
/** a state checkpoint of the clients every 5 s of recording */
const CHECKPOINT_MS = 5_000;

interface Checkpoint {
  /** time covered: everything before it is applied */
  t: number;
  /** number of `timeline` items already applied */
  n: number;
  clients: Map<string, ClientState>;
}

const cloneClients = (m: Map<string, ClientState>) => {
  const out = new Map<string, ClientState>();
  for (const [sid, c] of m) out.set(sid, { sid, label: c.label, groups: new Set(c.groups) });
  return out;
};

const emptyBucket = (): Bucket => ({ in: 0, out: 0, bcast: 0, deliveries: 0, wire: 0, trigger: 0 });

export class Recording {
  /** events sorted by `t` (arrival order for equal times) */
  events: ObsEvent[] = [];
  /** volume per second (key: second since the epoch) */
  readonly buckets = new Map<number, Bucket>();
  readonly clients = new Map<string, ClientState>();
  lastCounters: Counters | undefined;
  /** batches received, lost events reported by the module, sequence gaps */
  batches = 0;
  dropped = 0;
  gaps = 0;
  /** events removed at the start to stay under `maxEvents` */
  evicted = 0;
  private byId = new Map<number, ObsEvent>();
  private effectsOf = new Map<number, ObsEvent[]>();
  private lastSeq = new Map<string, number>();
  /**
   * Connections, departures, group joins and leaves, sorted by time, and state
   * checkpoints: enough to rebuild who is in which group at any time (replay).
   */
  private timeline: ObsEvent[] = [];
  private checkpoints: Checkpoint[] = [];
  /** first checkpoint taken from a full snapshot (-1: none) */
  private firstSnapshot = -1;
  /** changes with each checkpoint removed: earlier state keys are no longer valid */
  private generation = 0;
  private stateCache: MembershipState | undefined;

  constructor(readonly maxEvents = 500_000) {}

  /** Adds a batch; returns the added events (sorted). */
  ingest(batch: Batch): ObsEvent[] {
    this.batches++;
    this.dropped += batch.dropped;
    const prev = this.lastSeq.get(batch.agent.id);
    if (prev !== undefined && batch.seq !== prev + 1) this.gaps++;
    this.lastSeq.set(batch.agent.id, batch.seq);
    if (batch.counters) this.lastCounters = batch.counters;
    if (batch.snapshot) this.applySnapshot(batch);

    const added = [...batch.events].sort((a, b) => a.t - b.t);
    const lastT = this.events.length ? this.events[this.events.length - 1].t : -Infinity;
    for (const e of added) {
      this.events.push(e);
      this.index(e);
      if (MEMBERSHIP.has(e.k)) this.addToTimeline(e);
    }
    // The last seconds sent after a trigger are older: rare, re-sort.
    if (added.length && added[0].t < lastT) this.events.sort((a, b) => a.t - b.t);
    const last = this.events.length ? this.events[this.events.length - 1].t : batch.t;
    const cp = this.checkpoints[this.checkpoints.length - 1];
    if (batch.snapshot || !cp || last - cp.t >= CHECKPOINT_MS) {
      this.checkpoints.push({ t: Math.max(last, cp?.t ?? -Infinity), n: this.timeline.length, clients: cloneClients(this.clients) });
      if (batch.snapshot && this.firstSnapshot < 0) this.firstSnapshot = this.checkpoints.length - 1;
    }
    if (this.events.length > this.maxEvents) this.evict(Math.ceil(this.maxEvents / 10));
    return added;
  }

  /**
   * Clients and groups at time `t`: last checkpoint before `t`, then connections,
   * departures, group joins and leaves up to `t`. Before the first checkpoint: that one.
   * The result is kept as long as the state doesn't change (same key).
   */
  stateAt(t: number): MembershipState {
    const cps = this.checkpoints;
    if (!cps.length) return { key: "empty", clients: this.clients };
    let lo = 0;
    let hi = cps.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cps[mid].t <= t) lo = mid + 1;
      else hi = mid;
    }
    // Before the first snapshot, the state is only known through what changed: start from that
    // snapshot and undo, backwards, the joins, leaves, connections and departures down to `t`.
    const f = this.firstSnapshot;
    if (f >= 0 && lo - 1 < f) {
      const snap = cps[f];
      const m = Math.min(snap.n, indexAt(this.timeline, t + 1));
      const key = `${this.generation}:r${f}:${m}`;
      if (this.stateCache?.key === key) return this.stateCache;
      const clients = cloneClients(snap.clients);
      for (let k = snap.n - 1; k >= m; k--) undoMembership(clients, this.timeline[k]);
      return (this.stateCache = { key, clients });
    }
    const i = Math.max(0, lo - 1);
    const cp = cps[i];
    let end = cp.n;
    if (t >= cp.t) {
      end = Math.max(cp.n, indexAt(this.timeline, t + 1));
      // indexAt: first item ≥ t + 1; whole times in ms
    }
    const key = `${this.generation}:${i}:${end}`;
    if (this.stateCache?.key === key) return this.stateCache;
    const clients = cloneClients(cp.clients);
    for (let k = cp.n; k < end; k++) applyMembership(clients, this.timeline[k]);
    return (this.stateCache = { key, clients });
  }

  private addToTimeline(e: ObsEvent) {
    const tl = this.timeline;
    const lastCp = this.checkpoints[this.checkpoints.length - 1];
    if ((tl.length && e.t < tl[tl.length - 1].t) || (lastCp && e.t < lastCp.t)) {
      // Arrived late: put in its place; later checkpoints are no longer valid.
      const at = indexAt(tl, e.t + 1);
      tl.splice(at, 0, e);
      const keep = this.checkpoints.findIndex((c) => c.t > e.t);
      if (keep >= 0) {
        this.checkpoints.length = keep;
        if (this.firstSnapshot >= keep) this.firstSnapshot = -1;
        this.generation++;
      }
    } else {
      tl.push(e);
    }
  }

  /** Incoming message with the given id (to trace back the cause of a send). */
  cause(e: ObsEvent): ObsEvent | undefined {
    return "cause" in e && e.cause !== undefined ? this.byId.get(e.cause) : undefined;
  }

  /** Sends, group joins and leaves caused by an incoming message. */
  effects(e: ObsEvent): ObsEvent[] {
    return e.k === "in" && e.id !== undefined ? (this.effectsOf.get(e.id) ?? []) : [];
  }

  /** Delayed writes to this client within the second after `t`. */
  wireAfter(sid: string, t: number, withinMs = 1_000): ObsEvent[] {
    const out: ObsEvent[] = [];
    for (let i = indexAt(this.events, t); i < this.events.length && this.events[i].t <= t + withinMs; i++) {
      const e = this.events[i];
      if (e.k === "wire" && e.sid === sid) out.push(e);
    }
    return out;
  }

  /**
   * Timeline data: seconds and aligned series, for uPlot. The most recent second,
   * still in progress, is left out (otherwise the curves dive on the right when live).
   */
  series(): [number[], number[], number[], number[], number[]] {
    const secs = [...this.buckets.keys()].sort((a, b) => a - b);
    if (secs.length > 1) secs.pop();
    const x: number[] = [];
    const inn: number[] = [];
    const out: number[] = [];
    const bcast: number[] = [];
    const deliveries: number[] = [];
    if (secs.length === 0) return [x, inn, out, bcast, deliveries];
    // Seconds without events: zero, for a continuous timeline.
    for (let s = secs[0]; s <= secs[secs.length - 1]; s++) {
      const b = this.buckets.get(s) ?? emptyBucket();
      x.push(s);
      inn.push(b.in);
      out.push(b.out);
      bcast.push(b.bcast);
      deliveries.push(b.deliveries);
    }
    return [x, inn, out, bcast, deliveries];
  }

  /** Seconds with triggers, and how many (repeats grouped by the module included): marks on the timeline. */
  triggerMarks(): { s: number; n: number }[] {
    const marks: { s: number; n: number }[] = [];
    for (const [s, b] of this.buckets) if (b.trigger) marks.push({ s, n: b.trigger });
    return marks.sort((a, b) => a.s - b.s);
  }

  groups(): Map<string, string[]> {
    const groups = new Map<string, string[]>();
    for (const c of this.clients.values()) {
      for (const g of c.groups) {
        let list = groups.get(g);
        if (!list) groups.set(g, (list = []));
        list.push(c.sid);
      }
    }
    return groups;
  }

  private index(e: ObsEvent) {
    const s = Math.floor(e.t / 1000);
    let b = this.buckets.get(s);
    if (!b) this.buckets.set(s, (b = emptyBucket()));
    switch (e.k) {
      case "in":
        b.in++;
        if (e.id !== undefined) this.byId.set(e.id, e);
        break;
      case "out":
        b.out++;
        b.deliveries++;
        break;
      case "bcast":
        b.bcast++;
        b.deliveries += e.n;
        break;
      case "wire":
        b.wire++;
        break;
      case "trigger":
        b.trigger += e.count ?? 1;
        break;
      case "connect":
        this.clients.set(e.sid, { sid: e.sid, label: e.label, groups: new Set() });
        break;
      case "disconnect":
        this.clients.delete(e.sid);
        break;
      case "join":
        this.clients.get(e.sid)?.groups.add(e.group);
        break;
      case "leave":
        this.clients.get(e.sid)?.groups.delete(e.group);
        break;
    }
    if ("cause" in e && e.cause !== undefined) {
      let list = this.effectsOf.get(e.cause);
      if (!list) this.effectsOf.set(e.cause, (list = []));
      list.push(e);
    }
  }

  private applySnapshot(batch: Batch) {
    this.clients.clear();
    for (const nsp of Object.values(batch.snapshot!.namespaces)) {
      for (const s of nsp.sockets) this.clients.set(s.sid, { sid: s.sid, label: s.label, groups: new Set(s.groups) });
    }
  }

  private evict(n: number) {
    const gone = this.events.splice(0, n);
    this.evicted += gone.length;
    for (const e of gone) {
      if (e.k === "in" && e.id !== undefined) {
        this.byId.delete(e.id);
        this.effectsOf.delete(e.id);
      }
    }
    const first = this.events.length ? Math.floor(this.events[0].t / 1000) : Infinity;
    for (const s of this.buckets.keys()) if (s < first) this.buckets.delete(s);
    // Checkpoints: keep the last one before the first remaining event.
    const firstT = this.events.length ? this.events[0].t : Infinity;
    let k = 0;
    while (k + 1 < this.checkpoints.length && this.checkpoints[k + 1].t <= firstT) k++;
    if (k > 0) {
      this.checkpoints.splice(0, k);
      const drop = this.checkpoints[0].n;
      this.timeline.splice(0, drop);
      for (const c of this.checkpoints) c.n -= drop;
      // The first checkpoint kept serves as the base: never go back before it.
      this.firstSnapshot = Math.max(0, this.firstSnapshot - k);
      this.generation++;
    }
  }
}

/** Applies a connection, departure, group join or leave to a state. */
function applyMembership(clients: Map<string, ClientState>, e: ObsEvent) {
  switch (e.k) {
    case "connect":
      clients.set(e.sid, { sid: e.sid, label: e.label, groups: new Set() });
      break;
    case "disconnect":
      clients.delete(e.sid);
      break;
    case "join": {
      let c = clients.get(e.sid);
      if (!c) clients.set(e.sid, (c = { sid: e.sid, groups: new Set() }));
      c.groups.add(e.group);
      break;
    }
    case "leave":
      clients.get(e.sid)?.groups.delete(e.group);
      break;
  }
}

/** Undoes a connection, departure, group join or leave (going back in time). */
function undoMembership(clients: Map<string, ClientState>, e: ObsEvent) {
  switch (e.k) {
    case "connect":
      clients.delete(e.sid);
      break;
    case "disconnect":
      // Its groups come back with the leaves that preceded its departure (undone afterwards).
      if (!clients.has(e.sid)) clients.set(e.sid, { sid: e.sid, groups: new Set() });
      break;
    case "join":
      clients.get(e.sid)?.groups.delete(e.group);
      break;
    case "leave": {
      let c = clients.get(e.sid);
      if (!c) clients.set(e.sid, (c = { sid: e.sid, groups: new Set() }));
      c.groups.add(e.group);
      break;
    }
  }
}

/** Groups and their members, and clients without a group, of a state. */
export function groupsOf(clients: Map<string, ClientState>): { groups: Map<string, string[]>; loose: string[] } {
  const groups = new Map<string, string[]>();
  const loose: string[] = [];
  for (const c of clients.values()) {
    if (c.groups.size === 0) loose.push(c.sid);
    for (const g of c.groups) {
      let list = groups.get(g);
      if (!list) groups.set(g, (list = []));
      list.push(c.sid);
    }
  }
  return { groups, loose };
}

/** First index whose time is ≥ t (binary search; `list` sorted by `t`). */
export function indexAt(list: readonly { t: number }[], t: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
