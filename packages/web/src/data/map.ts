/**
 * Map: position of the server, groups (clusters) and clients (dots), membership links
 * for clients in several groups, message particles, and aggregated traffic.
 * Pure computations (testable); drawing lives in NetworkMap.vue (Canvas 2D).
 */

import type { ObsEvent } from "@sockpit/protocol";
import { indexAt } from "./recording.js";

export interface Point { x: number; y: number }

export interface GroupSpot extends Point {
  r: number;
  /** number of members */
  size: number;
}

export interface MapLayout {
  server: Point;
  /** clusters: the groups drawn as such */
  groups: Map<string, GroupSpot>;
  clients: Map<string, Point>;
  /** members of each group (all of them, including private rooms and background groups) */
  members: Map<string, string[]>;
  /** groups of each client that has several drawn as clusters */
  multi: Map<string, string[]>;
  /**
   * Membership links: a client in several groups is linked to each cluster it belongs
   * to (except the one it is drawn in). This is what shows that two players share a group.
   */
  links: { sid: string; group: string }[];
  /** clients placed between their clusters (groups of comparable sizes) */
  bridges: Set<string>;
  /** cluster each client is drawn in (absent: bridge between clusters, or no cluster) */
  host: Map<string, string>;
  /**
   * Private rooms: a group with a single member, who is also in another group (their
   * "mailbox"). No cluster: a message sent to this group goes straight to the player.
   */
  inboxes: Map<string, string>;
  /**
   * Background groups: those containing almost everyone (general lobby). No cluster,
   * nobody is placed in them: a ring around the map.
   */
  backgrounds: Map<string, GroupSpot>;
  /**
   * Crossing groups: clusters whose members all belong to another cluster too (teams spread
   * over several matches). A player is never drawn in one while they have another group.
   */
  crossing: Set<string>;
  /** What the next layout needs to keep clusters and players where they were (`layout(…, previous)`). */
  memory: LayoutMemory;
}

/** Places given by a layout, reused by the next one. */
export interface LayoutMemory {
  /** cluster order */
  order: string[];
  /** place of each client: its box (cluster, bridge, around the server) and its index there */
  slots: Map<string, { box: string; k: number }>;
  /** number of places of each box */
  capacity: Map<string, number>;
  /** center of each bridge */
  bridgeAt: Map<string, Point>;
}

const GOLDEN = 2.399963229728653;
/** share of clients above which a group becomes a background */
const BACKGROUND_SHARE = 0.8;
/** no background group below this number of clients (too few to tell) */
const BACKGROUND_MIN = 5;

/**
 * Layout. First of all, two kinds of groups are not drawn as clusters, recognized by
 * their size alone (nothing specific to a game or to Socket.IO):
 * - a private room (a single member, who is also in another group) becomes a property of the
 *   player;
 * - a background group (at least 80% of clients) becomes a ring around the map.
 * Then, clusters around the server, ordered so that groups sharing members
 * are neighbors: on a circle up to 12 groups, beyond that on concentric rings.
 * A client in a single group is in its cluster. A client in several groups is in the cluster
 * of its main group: leaving aside crossing groups (all of whose members are in another cluster
 * too: a team across matches), its only group, or the clearly smallest one (its match rather than
 * a general lobby); otherwise it is placed at the barycenter of its clusters, between them, with the
 * other clients of the same groups. In both cases, it is linked to the clusters of its other
 * groups. Clients without a cluster are spread around the server (over the whole disc if there
 * is no cluster).
 * With `previous` (the layout drawn just before), nothing moves needlessly: same groups, same
 * cluster order; each client keeps its place in its cluster while others come and go.
 * Coordinates in [0, 1] × [0, 1].
 */
export function layout(groups: Map<string, string[]>, loose: string[], previous?: MapLayout): MapLayout {
  const server = { x: 0.5, y: 0.5 };
  const out: MapLayout = {
    server, groups: new Map(), clients: new Map(), members: groups, multi: new Map(), links: [], bridges: new Set(), host: new Map(),
    inboxes: new Map(), backgrounds: new Map(), crossing: new Set(), memory: { order: [], slots: new Map(), capacity: new Map(), bridgeAt: new Map() },
  };
  const memory = out.memory;

  // Groups of each client.
  const memberOf = new Map<string, string[]>();
  for (const [g, sids] of groups) {
    for (const sid of sids) {
      const list = memberOf.get(sid);
      if (list) list.push(g);
      else memberOf.set(sid, [g]);
    }
  }
  const total = memberOf.size + loose.length;

  // Private rooms and background groups: recognized by their size.
  const clustered = new Map<string, string[]>();
  for (const [g, sids] of groups) {
    if (sids.length === 1 && memberOf.get(sids[0])!.length > 1) out.inboxes.set(g, sids[0]);
    else if (total >= BACKGROUND_MIN && sids.length >= BACKGROUND_SHARE * total) out.backgrounds.set(g, { ...server, r: 0, size: sids.length });
    else clustered.set(g, sids);
  }
  [...out.backgrounds.keys()].sort().forEach((g, i) => { out.backgrounds.get(g)!.r = 0.485 - i * 0.012; });
  const groupsOf = new Map<string, string[]>();
  for (const [g, sids] of clustered) for (const sid of sids) push(groupsOf, sid, g);
  for (const [sid, gs] of groupsOf) if (gs.length > 1) out.multi.set(sid, gs.sort());
  // Crossing groups: every member also belongs to another cluster (a team across matches).
  for (const [g, sids] of clustered) if (sids.length > 1 && sids.every((sid) => groupsOf.get(sid)!.length > 1)) out.crossing.add(g);

  // Clusters, in the order that brings groups sharing members together. Same groups as the
  // previous layout: same order, so that no cluster moves when players come and go.
  const names = [...clustered.keys()].sort();
  const same = previous !== undefined && previous.memory.order.length === names.length && previous.memory.order.every((g) => clustered.has(g));
  const order = same ? previous.memory.order : orderGroups(names, out.multi);
  memory.order = order;
  const spots = placeGroups(order.length);
  order.forEach((g, i) => out.groups.set(g, { ...spots.at[i], r: spots.r, size: clustered.get(g)!.length }));

  // Where to draw each client: its cluster (host), or a bridge between its clusters.
  const hosted = new Map<string, string[]>();
  const bridges = new Map<string, { at: Point; sids: string[] }>();
  for (const [g, sids] of clustered) {
    for (const sid of sids) {
      const gs = groupsOf.get(sid)!;
      if (gs.length === 1) {
        push(hosted, g, sid);
        continue;
      }
      if (gs[0] !== g) continue; // handled once, with its first group
      // A crossing group (a team) is never where the player is drawn while they have another one.
      const own = gs.filter((x) => !out.crossing.has(x));
      const candidates = own.length ? own : gs;
      const at = barycentre(candidates, out.groups);
      const host = candidates.length === 1 ? candidates[0] : mainGroup(candidates, clustered) ?? nearestGroup(at, out.groups, candidates);
      if (host) {
        push(hosted, host, sid);
        for (const other of gs) if (other !== host) out.links.push({ sid, group: other });
      } else {
        const key = candidates.join("\u0000");
        let b = bridges.get(key);
        if (!b) bridges.set(key, (b = { at, sids: [] }));
        b.sids.push(sid);
        for (const other of gs) out.links.push({ sid, group: other });
      }
    }
  }
  const prev = same ? previous.memory : undefined;
  for (const [g, sids] of hosted) {
    const c = out.groups.get(g)!;
    const box = `g:${g}`;
    const { slot, cap } = slots(box, sids, prev, memory);
    for (const sid of sids) {
      const p = spiral(slot.get(sid)!, cap);
      out.clients.set(sid, { x: c.x + p.x * c.r, y: c.y + p.y * c.r });
      out.host.set(sid, g);
    }
  }
  for (const [key, b] of bridges) {
    const box = `b:${key}`;
    // Away from the server, so as not to hide it; kept where it was while it exists.
    let { x, y } = prev?.bridgeAt.get(box) ?? b.at;
    const dx = x - 0.5;
    const dy = y - 0.5;
    const d = Math.hypot(dx, dy);
    if (d < 0.14) {
      const ux = d > 1e-6 ? dx / d : 0;
      const uy = d > 1e-6 ? dy / d : -1;
      x = 0.5 + ux * 0.14;
      y = 0.5 + uy * 0.14;
    }
    memory.bridgeAt.set(box, { x, y });
    const { slot, cap } = slots(box, b.sids, prev, memory);
    const rb = Math.min(spots.r, 0.006 + 0.006 * Math.sqrt(cap));
    for (const sid of b.sids) {
      const p = spiral(slot.get(sid)!, cap);
      out.clients.set(sid, { x: x + p.x * rb, y: y + p.y * rb });
      out.bridges.add(sid);
    }
  }
  // No cluster (no group, or only a private room or a background group): around the
  // server; over the whole disc if there is no cluster at all (a lobby shared by everyone, for example).
  const free = [...[...memberOf.keys()].filter((sid) => !groupsOf.has(sid)).sort(), ...loose];
  const [lo, hi] = out.groups.size ? [0.06, 0.13] : [0.08, 0.44];
  const { slot, cap } = slots(out.groups.size ? "free" : "free:disc", free, previous?.memory, memory);
  for (const sid of free) {
    const k = slot.get(sid)!;
    const rr = Math.sqrt(lo * lo + ((k + 0.5) / cap) * (hi * hi - lo * lo));
    const a = k * GOLDEN;
    out.clients.set(sid, { x: 0.5 + rr * Math.cos(a), y: 0.5 + rr * Math.sin(a) });
  }
  return out;
}

/**
 * Places in a box when they are counted (again): a quarter more than its clients, plus 3. A few
 * arrivals then move nobody, even in a small cluster.
 */
const HEADROOM = 1.25;
const EXTRA = 3;

/**
 * Places of the clients of a box (a cluster, a bridge, the area around the server): each one keeps
 * the place it had in the previous layout; a newcomer takes the first free one (nearest the
 * center). The places are only counted again when the box overflows or is down to a third of
 * them: only then is everyone placed again. Measured with 200 players in 20 rooms and 4 teams:
 * about one player per second moves without changing group (112 before).
 */
function slots(box: string, sids: string[], prev: LayoutMemory | undefined, memory: LayoutMemory): { slot: Map<string, number>; cap: number } {
  const slot = new Map<string, number>();
  const before = prev?.capacity.get(box);
  const keep = before !== undefined && sids.length <= before && sids.length * 3 > before;
  const cap = keep ? before : Math.ceil(sids.length * HEADROOM) + EXTRA;
  if (keep) {
    const taken = new Set<number>();
    for (const sid of sids) {
      const old = prev!.slots.get(sid);
      if (old && old.box === box && old.k < cap && !taken.has(old.k)) { slot.set(sid, old.k); taken.add(old.k); }
    }
    let k = 0;
    for (const sid of sids) {
      if (slot.has(sid)) continue;
      while (taken.has(k)) k++;
      slot.set(sid, k);
      taken.add(k);
    }
  } else {
    sids.forEach((sid, k) => slot.set(sid, k));
  }
  for (const [sid, k] of slot) memory.slots.set(sid, { box, k });
  memory.capacity.set(box, cap);
  return { slot, cap };
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

/** Barycenter of the clusters, each group weighing 1 / size² (small groups pull harder). */
function barycentre(gs: string[], spots: Map<string, GroupSpot>): Point {
  let x = 0;
  let y = 0;
  let w = 0;
  for (const g of gs) {
    const c = spots.get(g)!;
    const k = 1 / Math.max(1, c.size) ** 2;
    x += c.x * k;
    y += c.y * k;
    w += k;
  }
  return { x: x / w, y: y / w };
}

/**
 * A client's main group: the smallest one, if clearly so (half as many members as
 * the next). A 10-player match wins over a 25-player team or a general lobby;
 * two matches of the same size don't (the client is placed between them).
 */
function mainGroup(gs: string[], groups: Map<string, string[]>): string | undefined {
  const sizes = gs.map((g) => ({ g, n: groups.get(g)!.length })).sort((a, b) => a.n - b.n || (a.g < b.g ? -1 : 1));
  return sizes[0].n * 2 <= sizes[1].n ? sizes[0].g : undefined;
}

/** Cluster (among `gs`) that contains the point, within 1.3 radii; otherwise none. */
function nearestGroup(p: Point, spots: Map<string, GroupSpot>, gs: string[]): string | undefined {
  let best: string | undefined;
  let bestD = Infinity;
  for (const g of gs) {
    const c = spots.get(g)!;
    const d = Math.hypot(c.x - p.x, c.y - p.y) / c.r;
    if (d < bestD) { bestD = d; best = g; }
  }
  return bestD <= 1.3 ? best : undefined;
}

/**
 * Cluster order: each time, chain the group that shares the most members with the
 * last ones placed (ties: name order). Without shared members: name order.
 */
export function orderGroups(names: string[], multi: Map<string, string[]>): string[] {
  if (multi.size === 0 || names.length < 3) return names;
  const shared = new Map<string, Map<string, number>>();
  const add = (a: string, b: string) => {
    let m = shared.get(a);
    if (!m) shared.set(a, (m = new Map()));
    m.set(b, (m.get(b) ?? 0) + 1);
  };
  for (const gs of multi.values()) {
    const list = gs.slice(0, 10);
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) { add(list[i], list[j]); add(list[j], list[i]); }
  }
  // Start at one end of the chain: the group linked to the others the fewest times (but at least once).
  let start = names[0];
  let startScore = Infinity;
  for (const g of names) {
    let s = 0;
    for (const n of shared.get(g)?.values() ?? []) s += n;
    if (s > 0 && s < startScore) { startScore = s; start = g; }
  }
  const order = [start];
  const left = new Set(names);
  left.delete(start);
  while (left.size) {
    let best: string | undefined;
    let bestScore = 0;
    // The last three placed, the most recent counts double.
    for (const g of left) {
      let s = 0;
      for (let k = 1; k <= 3 && k <= order.length; k++) s += (shared.get(order[order.length - k])?.get(g) ?? 0) * (k === 1 ? 2 : 1);
      if (s > bestScore) { bestScore = s; best = g; }
    }
    if (!best) best = left.values().next().value as string;
    order.push(best);
    left.delete(best);
  }
  return order;
}

/**
 * Cluster centers: a circle up to 12 groups; beyond that, concentric rings filled
 * in order (neighbors in the order are neighbors on the map).
 */
function placeGroups(n: number): { at: Point[]; r: number } {
  const at: Point[] = [];
  if (n === 0) return { at, r: 0.05 };
  if (n <= 12) {
    const ring = 0.34;
    const r = Math.min(0.11, ((Math.PI * ring) / n) * 0.9);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      at.push({ x: 0.5 + ring * Math.cos(a), y: 0.5 + ring * Math.sin(a) });
    }
    return { at, r };
  }
  const inner = 0.17;
  const outer = 0.47;
  let r = Math.sqrt((outer * outer - inner * inner) / n) * 0.45;
  let rings: { rho: number; cap: number }[] = [];
  for (let tries = 0; tries < 60; tries++) {
    rings = [];
    for (let rho = outer - r; rho >= inner + r - 1e-9; rho -= 2.15 * r) rings.push({ rho, cap: Math.floor((2 * Math.PI * rho) / (2.15 * r)) });
    if (rings.reduce((s, x) => s + x.cap, 0) >= n) break;
    r *= 0.96;
  }
  // Distribution proportional to the room on each ring.
  const total = rings.reduce((s, x) => s + x.cap, 0);
  let left = n;
  rings.forEach((ring, k) => {
    const count = k === rings.length - 1 ? left : Math.min(left, ring.cap, Math.round((n * ring.cap) / total));
    left -= count;
    for (let j = 0; j < count; j++) {
      const a = (j / count) * Math.PI * 2 - Math.PI / 2 + k * 0.35;
      at.push({ x: 0.5 + ring.rho * Math.cos(a), y: 0.5 + ring.rho * Math.sin(a) });
    }
  });
  return { at, r };
}

/** Vogel spiral: n points spread over the unit disc. */
function spiral(k: number, n: number): Point {
  const rr = Math.sqrt((k + 0.5) / Math.max(1, n));
  const a = k * GOLDEN;
  return { x: rr * Math.cos(a) * 0.9, y: rr * Math.sin(a) * 0.9 };
}

/* ----- Selected message ----- */

/** What to highlight on the map for a selected message. */
export interface Highlight {
  segments: [Point, Point][];
  /** target clusters */
  rings: (Point & { r: number })[];
  /** clients involved (sender, recipient) */
  points: Point[];
}

/** A message's path on the map: sender → server → groups or recipient client. */
export function highlight(e: ObsEvent, L: MapLayout): Highlight {
  const h: Highlight = { segments: [], rings: [], points: [] };
  const client = (sid: string) => L.clients.get(sid);
  const group = (g: string) => L.groups.get(g);
  switch (e.k) {
    case "in":
    case "out": {
      const p = client(e.sid);
      if (p) { h.segments.push([p, L.server]); h.points.push(p); }
      break;
    }
    case "bcast": {
      const from = e.from !== "server" ? client(e.from) : undefined;
      if (from) { h.segments.push([from, L.server]); h.points.push(from); }
      for (const g of e.groups) {
        const inbox = L.inboxes.get(g);
        const bg = L.backgrounds.get(g);
        if (bg) { h.rings.push(bg); continue; }
        const c = group(g) ?? client(inbox ?? g);
        if (!c) continue;
        h.segments.push([L.server, c]);
        if ("r" in c) h.rings.push(c as Point & { r: number });
        else h.points.push(c);
      }
      // Whole space: every cluster and the background groups.
      if (e.groups.length === 0) {
        for (const c of L.groups.values()) { h.segments.push([L.server, c]); h.rings.push(c); }
        for (const c of L.backgrounds.values()) h.rings.push(c);
      }
      break;
    }
    case "join":
    case "leave": {
      const p = client(e.sid);
      const c = group(e.group);
      if (p) h.points.push(p);
      if (c) h.rings.push(c);
      if (p && c) h.segments.push([p, c]);
      break;
    }
    case "connect":
    case "disconnect":
    case "wire": {
      const p = client(e.sid);
      if (p) h.points.push(p);
      break;
    }
  }
  return h;
}

/* ----- Particles ----- */

/** Particle colors (one per message kind). */
export type ParticleKind = "in" | "out" | "bcast" | "join" | "leave";

/** Particle travel time (recording ms: slow-motion replay slows them down). */
export const FLIGHT_MS: Record<ParticleKind, number> = { in: 450, out: 450, bcast: 750, join: 500, leave: 500 };
const MAX_FLIGHT_MS = 750;
const PULSE_MS = 700;
const TRIGGER_PULSE_MS = 1_500;

export interface Particles {
  /** trails, per kind: x0, y0, x1, y1 in a row (map coordinates) */
  streaks: Record<ParticleKind, number[]>;
  /** weight of each trail, per kind, same order (messages or deliveries represented; usually 1) */
  heavy: Record<ParticleKind, number[]>;
  /** expanding rings: x, y, progress (0 → 1), kind */
  pulses: { x: number; y: number; p: number; kind: "wire" | "connect" | "disconnect" | "trigger" }[];
  /** true: too many deliveries, one particle per cluster instead of one per recipient */
  grouped: boolean;
  /** number of particles */
  count: number;
  /** deliveries in flight (what decides grouped mode) */
  load: number;
}

export interface ParticleOptions {
  /** above this number of deliveries in flight: one particle per cluster (default 2,500) */
  budget?: number;
  /** above this number of recipients, a broadcast goes to the clusters (default 60) */
  perEventMax?: number;
  /** force the mode (hysteresis kept by the caller) */
  grouped?: boolean;
}

/** Above this number of deliveries in flight: grouped mode. */
export const PARTICLE_BUDGET = 2_500;

/** target of a broadcast to the whole space */
const ALL = "\u0000all";
/**
 * A broadcast to a background group (or to the whole space): at most this many particles, towards
 * recipients that change from one message to the next; each one grows with what it represents.
 */
const SAMPLE = 8;

/** Particle grouping slice when there are too many (ms). */
const BUCKET_MS = 150;

/**
 * Particles of the messages in flight at time `T`: a message sent at `t` is at progress
 * (T - t) / its travel time. Player → server for a received message, server → player for a
 * direct send, server → cluster → each recipient for a broadcast (the path from the
 * sender to the server is that of the received message that caused it).
 * Too many deliveries in flight (`budget`): one particle per cluster and per 150 ms slice, bigger
 * according to the number of messages it represents.
 * Pure function of `T`: identical live, paused (frozen particles) and in replay.
 */
export function particles(events: readonly ObsEvent[], T: number, L: MapLayout, options: ParticleOptions = {}): Particles {
  const res: Particles = { streaks: { in: [], out: [], bcast: [], join: [], leave: [] }, heavy: { in: [], out: [], bcast: [], join: [], leave: [] }, pulses: [], grouped: false, count: 0, load: 0 };
  const start = indexAt(events, T - TRIGGER_PULSE_MS);
  const end = indexAt(events, T + 1);
  const flightStart = indexAt(events, T - MAX_FLIGHT_MS);
  const perEventMax = options.perEventMax ?? 60;

  // Deliveries in flight: decides one particle per recipient or per cluster.
  let deliveries = 0;
  for (let i = flightStart; i < end; i++) {
    const e = events[i];
    if (e.k === "bcast") deliveries += e.n <= perEventMax ? e.n : Math.max(1, e.groups.length);
    else deliveries++;
  }
  res.load = deliveries;
  const grouped = (res.grouped = options.grouped ?? deliveries > (options.budget ?? PARTICLE_BUDGET));

  const S = L.server;
  /** grouped mode: bursts per cluster and per slice */
  const bursts = new Map<string, { kind: ParticleKind; path: Point[]; t: number; w: number }>();
  const burst = (kind: ParticleKind, to: string, path: Point[], t: number, w: number) => {
    const b0 = Math.floor(t / BUCKET_MS) * BUCKET_MS;
    const key = `${kind}\u0000${to}\u0000${b0}`;
    const b = bursts.get(key);
    if (b) b.w += w;
    else bursts.set(key, { kind, path, t: b0, w });
  };
  /** starting point of a client in grouped mode: its cluster */
  const spotOf = (sid: string): [string, Point] | undefined => {
    const g = L.host.get(sid);
    if (g) return [g, L.groups.get(g)!];
    const p = L.clients.get(sid);
    return p ? [sid, p] : undefined;
  };
  for (let i = start; i < end; i++) {
    const e = events[i];
    const age = T - e.t;
    if (e.k === "trigger") {
      if (age < TRIGGER_PULSE_MS) res.pulses.push({ x: S.x, y: S.y, p: age / TRIGGER_PULSE_MS, kind: "trigger" });
      continue;
    }
    if (i < flightStart) continue;
    switch (e.k) {
      case "in":
      case "out": {
        if (grouped) {
          const s = spotOf(e.sid);
          if (s) burst(e.k, s[0], e.k === "in" ? [s[1], S] : [S, s[1]], e.t, 1);
          break;
        }
        const p = L.clients.get(e.sid);
        if (p) streak(res, e.k, e.k === "in" ? [p, S] : [S, p], age / FLIGHT_MS[e.k]);
        break;
      }
      case "bcast": {
        const q = age / FLIGHT_MS.bcast;
        if (q >= 1) break;
        // No group: the whole space, i.e. every client.
        const targets = e.groups.length ? e.groups : [ALL];
        const many = grouped || e.n > perEventMax;
        const w = Math.max(1, e.n / targets.length);
        const except = new Set<string>();
        if (!many) {
          for (const x of e.except) {
            except.add(x);
            for (const m of L.members.get(x) ?? []) except.add(m);
          }
        }
        const seen = new Set<string>();
        for (const g of targets) {
          // Private room: the message goes straight to the player, like a direct send.
          const inbox = L.inboxes.get(g);
          const direct = inbox !== undefined ? L.clients.get(inbox) : L.groups.has(g) ? undefined : L.clients.get(g);
          if (direct) {
            const k = inbox !== undefined ? "out" : "bcast";
            if (grouped) burst(k, g, [S, direct], e.t, 1);
            else streak(res, k, [S, direct], age / FLIGHT_MS[k]);
            continue;
          }
          const c = L.groups.get(g);
          if (c) {
            if (many) {
              if (grouped) burst("bcast", g, [S, c], e.t, w);
              else streak(res, "bcast", [S, c], q, w);
              continue;
            }
            for (const sid of L.members.get(g) ?? []) {
              if (except.has(sid) || seen.has(sid)) continue;
              seen.add(sid);
              const m = L.clients.get(sid);
              if (m) streak(res, "bcast", [S, c, m], q);
            }
            continue;
          }
          // Background group or whole space: to each member, or to a sample if there are too many.
          const members = g === ALL ? [...L.clients.keys()] : (L.members.get(g) ?? []);
          if (!many && members.length <= SAMPLE) {
            for (const sid of members) {
              if (except.has(sid) || seen.has(sid)) continue;
              seen.add(sid);
              const m = L.clients.get(sid);
              if (m) streak(res, "bcast", [S, m], q);
            }
            continue;
          }
          const k = Math.min(SAMPLE, members.length);
          const offset = (Math.floor(e.t) * 7 + i * 13) % Math.max(1, members.length);
          for (let j = 0; j < k; j++) {
            const m = L.clients.get(members[(offset + Math.floor((j * members.length) / k)) % members.length]);
            if (!m) continue;
            if (grouped) burst("bcast", `${g}#${j}`, [S, m], e.t, w / k);
            else streak(res, "bcast", [S, m], q, w / k);
          }
        }
        break;
      }
      case "join":
      case "leave": {
        const p = L.clients.get(e.sid);
        const c = L.groups.get(e.group);
        if (p && c) streak(res, e.k, e.k === "join" ? [p, c] : [c, p], age / FLIGHT_MS[e.k]);
        break;
      }
      case "wire":
      case "connect":
      case "disconnect": {
        const p = L.clients.get(e.sid);
        if (p && age < PULSE_MS) res.pulses.push({ x: p.x, y: p.y, p: age / PULSE_MS, kind: e.k });
        break;
      }
    }
  }
  for (const b of bursts.values()) streak(res, b.kind, b.path, (T - b.t) / FLIGHT_MS[b.kind], b.w);
  res.count = Object.values(res.streaks).reduce((n, s) => n + s.length / 4, 0);
  return res;
}

/** Trail length, as a share of the path. */
const TAIL = 0.12;

/** Adds a particle's trail at progress `p` (0 → 1) along a path, with its weight. */
function streak(res: Particles, kind: ParticleKind, path: Point[], p: number, weight = 1) {
  if (p < 0 || p >= 1) return;
  const a = along(path, Math.max(0, p - TAIL));
  const b = along(path, p);
  res.streaks[kind].push(a.x, a.y, b.x, b.y);
  res.heavy[kind].push(weight);
}

/** Point at progress `p` along a path, each segment taking an equal share of the time. */
function along(path: Point[], p: number): Point {
  const segs = path.length - 1;
  const f = Math.min(segs - 1e-9, p * segs);
  const i = Math.floor(f);
  const u = f - i;
  const a = path[i];
  const b = path[i + 1];
  return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
}

/* ----- Aggregated traffic ----- */

/** Aggregated traffic: per client (to and from the server) and per group (broadcasts). */
export interface Traffic {
  /** client → server */
  up: Map<string, number>;
  /** server → client (direct sends) */
  down: Map<string, number>;
  /** server → group (broadcasts), in deliveries */
  toGroup: Map<string, number>;
  /** clients whose network write had to wait */
  slow: Set<string>;
  /** broadcasts to the whole space, in deliveries */
  toAll: number;
}

/** Aggregates the events of ]t - windowMs, t] (`events` sorted by time). */
export function traffic(events: readonly ObsEvent[], t: number, windowMs: number): Traffic {
  const tr: Traffic = { up: new Map(), down: new Map(), toGroup: new Map(), slow: new Set(), toAll: 0 };
  const add = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);
  const end = indexAt(events, t + 1);
  for (let i = indexAt(events, t - windowMs + 1); i < end; i++) {
    const e = events[i];
    if (e.k === "in") add(tr.up, e.sid, 1);
    else if (e.k === "out") add(tr.down, e.sid, 1);
    else if (e.k === "bcast") {
      if (e.groups.length === 0) tr.toAll += e.n;
      for (const g of e.groups) add(tr.toGroup, g, e.n);
    } else if (e.k === "wire") tr.slow.add(e.sid);
  }
  return tr;
}
