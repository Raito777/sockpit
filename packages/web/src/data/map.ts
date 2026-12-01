/**
 * Carte : position du serveur, des groupes (grappes) et des clients (points), liens d'appartenance
 * pour les clients de plusieurs groupes, particules des messages, et trafic agrégé.
 * Calculs purs (testables) ; le dessin est dans NetworkMap.vue (Canvas 2D).
 */

import type { ObsEvent } from "@sockpit/protocol";
import { indexAt } from "./recording.js";

export interface Point { x: number; y: number }

export interface GroupSpot extends Point {
  r: number;
  /** nombre de membres */
  size: number;
}

export interface MapLayout {
  server: Point;
  /** grappes : les groupes dessinés comme tels */
  groups: Map<string, GroupSpot>;
  clients: Map<string, Point>;
  /** membres de chaque groupe (tous, y compris rooms privées et groupes de fond) */
  members: Map<string, string[]>;
  /** groupes de chaque client qui en a plusieurs dessinés en grappes */
  multi: Map<string, string[]>;
  /**
   * Liens d'appartenance : un client de plusieurs groupes est relié à chaque grappe dont il fait
   * partie (sauf celle où il est dessiné). C'est ce qui montre que deux joueurs partagent un groupe.
   */
  links: { sid: string; group: string }[];
  /** clients placés entre leurs grappes (groupes de tailles comparables) */
  bridges: Set<string>;
  /** grappe où chaque client est dessiné (absent : pont entre grappes, ou sans grappe) */
  host: Map<string, string>;
  /**
   * Rooms privées : groupe d'un seul membre, qui est aussi dans un autre groupe (sa « boîte aux
   * lettres »). Pas de grappe : un message envoyé à ce groupe va droit au joueur.
   */
  inboxes: Map<string, string>;
  /**
   * Groupes de fond : ceux qui contiennent presque tout le monde (salon général). Pas de grappe,
   * personne n'y est rangé : un anneau autour de la carte.
   */
  backgrounds: Map<string, GroupSpot>;
}

const GOLDEN = 2.399963229728653;
/** part des clients au-delà de laquelle un groupe devient un fond */
const BACKGROUND_SHARE = 0.8;
/** pas de groupe de fond en dessous de ce nombre de clients (trop peu pour en juger) */
const BACKGROUND_MIN = 5;

/**
 * Disposition. Avant tout, deux sortes de groupes ne sont pas dessinées en grappes, reconnues à
 * leur seule taille (rien de propre à un jeu ni à Socket.IO) :
 * - une room privée (un seul membre, qui est aussi dans un autre groupe) devient une propriété du
 *   joueur ;
 * - un groupe de fond (au moins 80 % des clients) devient un anneau autour de la carte.
 * Ensuite, grappes autour du serveur, rangées pour que les groupes qui partagent des membres
 * soient voisins : sur un cercle jusqu'à 12 groupes, au-delà sur des anneaux concentriques.
 * Un client d'un seul groupe est dans sa grappe. Un client de plusieurs groupes est dans la grappe
 * de son groupe principal (nettement plus petit que les autres : sa partie plutôt que son équipe) ;
 * sinon il est placé au barycentre de ses grappes, entre elles, avec les autres clients des mêmes
 * groupes. Dans les deux cas, il est relié aux grappes de ses autres groupes. Les clients sans
 * grappe sont répartis autour du serveur (dans tout le disque s'il n'y a aucune grappe).
 * Coordonnées dans [0, 1] × [0, 1].
 */
export function layout(groups: Map<string, string[]>, loose: string[]): MapLayout {
  const server = { x: 0.5, y: 0.5 };
  const out: MapLayout = {
    server, groups: new Map(), clients: new Map(), members: groups, multi: new Map(), links: [], bridges: new Set(), host: new Map(),
    inboxes: new Map(), backgrounds: new Map(),
  };

  // Groupes de chaque client.
  const memberOf = new Map<string, string[]>();
  for (const [g, sids] of groups) {
    for (const sid of sids) {
      const list = memberOf.get(sid);
      if (list) list.push(g);
      else memberOf.set(sid, [g]);
    }
  }
  const total = memberOf.size + loose.length;

  // Rooms privées et groupes de fond : reconnus à leur taille.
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

  // Grappes, dans l'ordre qui rapproche les groupes qui partagent des membres.
  const order = orderGroups([...clustered.keys()].sort(), out.multi);
  const spots = placeGroups(order.length);
  order.forEach((g, i) => out.groups.set(g, { ...spots.at[i], r: spots.r, size: clustered.get(g)!.length }));

  // Où dessiner chaque client : sa grappe (hôte), ou un pont entre ses grappes.
  const hosted = new Map<string, string[]>();
  const bridges = new Map<string, { at: Point; sids: string[] }>();
  for (const [g, sids] of clustered) {
    for (const sid of sids) {
      const gs = groupsOf.get(sid)!;
      if (gs.length === 1) {
        push(hosted, g, sid);
        continue;
      }
      if (gs[0] !== g) continue; // traité une fois, avec son premier groupe
      const at = barycentre(gs, out.groups);
      const host = mainGroup(gs, clustered) ?? nearestGroup(at, out.groups, gs);
      if (host) {
        push(hosted, host, sid);
        for (const other of gs) if (other !== host) out.links.push({ sid, group: other });
      } else {
        const key = gs.join("\u0000");
        let b = bridges.get(key);
        if (!b) bridges.set(key, (b = { at, sids: [] }));
        b.sids.push(sid);
        for (const other of gs) out.links.push({ sid, group: other });
      }
    }
  }
  for (const [g, sids] of hosted) {
    const c = out.groups.get(g)!;
    sids.forEach((sid, k) => {
      const p = spiral(k, sids.length);
      out.clients.set(sid, { x: c.x + p.x * c.r, y: c.y + p.y * c.r });
      out.host.set(sid, g);
    });
  }
  for (const b of bridges.values()) {
    // Loin du serveur, pour ne pas le cacher.
    let { x, y } = b.at;
    const dx = x - 0.5;
    const dy = y - 0.5;
    const d = Math.hypot(dx, dy);
    if (d < 0.14) {
      const ux = d > 1e-6 ? dx / d : 0;
      const uy = d > 1e-6 ? dy / d : -1;
      x = 0.5 + ux * 0.14;
      y = 0.5 + uy * 0.14;
    }
    const rb = Math.min(spots.r, 0.006 + 0.006 * Math.sqrt(b.sids.length));
    b.sids.forEach((sid, k) => {
      const p = spiral(k, b.sids.length);
      out.clients.set(sid, { x: x + p.x * rb, y: y + p.y * rb });
      out.bridges.add(sid);
    });
  }
  // Sans grappe (sans groupe, ou seulement une room privée ou un groupe de fond) : autour du
  // serveur ; dans tout le disque s'il n'y a aucune grappe (salon commun à tous, par exemple).
  const free = [...[...memberOf.keys()].filter((sid) => !groupsOf.has(sid)).sort(), ...loose];
  const [lo, hi] = out.groups.size ? [0.06, 0.13] : [0.08, 0.44];
  free.forEach((sid, k) => {
    const rr = Math.sqrt(lo * lo + ((k + 0.5) / free.length) * (hi * hi - lo * lo));
    const a = k * GOLDEN;
    out.clients.set(sid, { x: 0.5 + rr * Math.cos(a), y: 0.5 + rr * Math.sin(a) });
  });
  return out;
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

/** Barycentre des grappes, chaque groupe pesant 1 / taille² (les petits groupes tirent plus fort). */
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
 * Groupe principal d'un client : le plus petit, s'il l'est nettement (moitié moins de membres que
 * le suivant). Une partie de 10 joueurs l'emporte sur une équipe de 25 ou un salon général ;
 * deux parties de même taille, non (le client est placé entre elles).
 */
function mainGroup(gs: string[], groups: Map<string, string[]>): string | undefined {
  const sizes = gs.map((g) => ({ g, n: groups.get(g)!.length })).sort((a, b) => a.n - b.n || (a.g < b.g ? -1 : 1));
  return sizes[0].n * 2 <= sizes[1].n ? sizes[0].g : undefined;
}

/** Grappe (parmi `gs`) qui contient le point, à 1,3 rayon près ; sinon aucune. */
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
 * Ordre des grappes : on enchaîne chaque fois le groupe qui partage le plus de membres avec les
 * derniers placés (à égalité, ordre des noms). Sans membres partagés : ordre des noms.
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
  // Commencer par un bout de chaîne : le groupe lié aux autres le moins de fois (mais au moins une).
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
    // Les trois derniers placés, le plus récent compte double.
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
 * Centres des grappes : un cercle jusqu'à 12 groupes ; au-delà, anneaux concentriques remplis
 * dans l'ordre (des voisins dans l'ordre sont voisins sur la carte).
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
  // Répartition proportionnelle à la place de chaque anneau.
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

/** Spirale de Vogel : n points répartis dans le disque unité. */
function spiral(k: number, n: number): Point {
  const rr = Math.sqrt((k + 0.5) / Math.max(1, n));
  const a = k * GOLDEN;
  return { x: rr * Math.cos(a) * 0.9, y: rr * Math.sin(a) * 0.9 };
}

/* ----- Message sélectionné ----- */

/** Ce qu'il faut souligner sur la carte pour un message sélectionné. */
export interface Highlight {
  segments: [Point, Point][];
  /** grappes visées */
  rings: (Point & { r: number })[];
  /** clients concernés (émetteur, destinataire) */
  points: Point[];
}

/** Chemin d'un message sur la carte : émetteur → serveur → groupes ou client destinataire. */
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
      // Tout l'espace : toutes les grappes et les groupes de fond.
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

/* ----- Particules ----- */

/** Couleurs des particules (une par sorte de message). */
export type ParticleKind = "in" | "out" | "bcast" | "join" | "leave";

/** Durée du trajet d'une particule (ms d'enregistrement : la relecture au ralenti les ralentit). */
export const FLIGHT_MS: Record<ParticleKind, number> = { in: 450, out: 450, bcast: 750, join: 500, leave: 500 };
const MAX_FLIGHT_MS = 750;
const PULSE_MS = 700;
const TRIGGER_PULSE_MS = 1_500;

export interface Particles {
  /** traînées, par sorte : x0, y0, x1, y1 à la suite (coordonnées de la carte) */
  streaks: Record<ParticleKind, number[]>;
  /** poids de chaque traînée, par sorte, même ordre (messages ou livraisons représentés ; 1 en général) */
  heavy: Record<ParticleKind, number[]>;
  /** anneaux qui s'élargissent : x, y, avancement (0 → 1), sorte */
  pulses: { x: number; y: number; p: number; kind: "wire" | "connect" | "disconnect" | "trigger" }[];
  /** true : trop de livraisons, une particule par grappe au lieu d'une par destinataire */
  grouped: boolean;
  /** nombre de particules */
  count: number;
  /** livraisons en vol (ce qui décide du mode regroupé) */
  load: number;
}

export interface ParticleOptions {
  /** au-delà de ce nombre de livraisons en vol : une particule par grappe (défaut 2 500) */
  budget?: number;
  /** au-delà de ce nombre de destinataires, une diffusion part vers les grappes (défaut 60) */
  perEventMax?: number;
  /** imposer le mode (hystérésis tenue par l'appelant) */
  grouped?: boolean;
}

/** Au-delà de ce nombre de livraisons en vol : mode regroupé. */
export const PARTICLE_BUDGET = 2_500;

/** cible d'une diffusion à tout l'espace */
const ALL = "\u0000tous";
/**
 * Une diffusion à un groupe de fond (ou à tout l'espace) : au plus autant de particules, vers des
 * destinataires qui changent d'un message à l'autre ; chacune grossit selon ce qu'elle représente.
 */
const SAMPLE = 8;

/** Tranche de regroupement des particules quand il y en a trop (ms). */
const BUCKET_MS = 150;

/**
 * Particules des messages en vol à l'instant `T` : un message parti à `t` est à l'avancement
 * (T - t) / durée de son trajet. Joueur → serveur pour un message reçu, serveur → joueur pour un
 * envoi direct, serveur → grappe → chaque destinataire pour une diffusion (le trajet de
 * l'émetteur vers le serveur est celui du message reçu qui l'a causée).
 * Trop de livraisons en vol (`budget`) : une particule par grappe et par tranche de 150 ms, plus
 * grosse selon le nombre de messages qu'elle représente.
 * Fonction pure de `T` : identique en direct, en pause (particules figées) et en relecture.
 */
export function particles(events: readonly ObsEvent[], T: number, L: MapLayout, options: ParticleOptions = {}): Particles {
  const res: Particles = { streaks: { in: [], out: [], bcast: [], join: [], leave: [] }, heavy: { in: [], out: [], bcast: [], join: [], leave: [] }, pulses: [], grouped: false, count: 0, load: 0 };
  const start = indexAt(events, T - TRIGGER_PULSE_MS);
  const end = indexAt(events, T + 1);
  const flightStart = indexAt(events, T - MAX_FLIGHT_MS);
  const perEventMax = options.perEventMax ?? 60;

  // Livraisons en vol : décide une particule par destinataire ou par grappe.
  let deliveries = 0;
  for (let i = flightStart; i < end; i++) {
    const e = events[i];
    if (e.k === "bcast") deliveries += e.n <= perEventMax ? e.n : Math.max(1, e.groups.length);
    else deliveries++;
  }
  res.load = deliveries;
  const grouped = (res.grouped = options.grouped ?? deliveries > (options.budget ?? PARTICLE_BUDGET));

  const S = L.server;
  /** mode regroupé : rafales par grappe et par tranche */
  const bursts = new Map<string, { kind: ParticleKind; path: Point[]; t: number; w: number }>();
  const burst = (kind: ParticleKind, to: string, path: Point[], t: number, w: number) => {
    const b0 = Math.floor(t / BUCKET_MS) * BUCKET_MS;
    const key = `${kind}\u0000${to}\u0000${b0}`;
    const b = bursts.get(key);
    if (b) b.w += w;
    else bursts.set(key, { kind, path, t: b0, w });
  };
  /** point de départ d'un client en mode regroupé : sa grappe */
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
        // Sans groupe : tout l'espace, c'est-à-dire tous les clients.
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
          // Room privée : le message va droit au joueur, comme un envoi direct.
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
          // Groupe de fond ou tout l'espace : vers chaque membre, ou vers un échantillon s'il y en a trop.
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

/** Longueur de la traînée, en part du trajet. */
const TAIL = 0.12;

/** Ajoute la traînée d'une particule à l'avancement `p` (0 → 1) le long d'un trajet, avec son poids. */
function streak(res: Particles, kind: ParticleKind, path: Point[], p: number, weight = 1) {
  if (p < 0 || p >= 1) return;
  const a = along(path, Math.max(0, p - TAIL));
  const b = along(path, p);
  res.streaks[kind].push(a.x, a.y, b.x, b.y);
  res.heavy[kind].push(weight);
}

/** Point à l'avancement `p` d'un trajet, chaque segment prenant une part égale du temps. */
function along(path: Point[], p: number): Point {
  const segs = path.length - 1;
  const f = Math.min(segs - 1e-9, p * segs);
  const i = Math.floor(f);
  const u = f - i;
  const a = path[i];
  const b = path[i + 1];
  return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
}

/* ----- Trafic agrégé ----- */

/** Trafic agrégé : par client (vers et depuis le serveur) et par groupe (diffusions). */
export interface Traffic {
  /** client → serveur */
  up: Map<string, number>;
  /** serveur → client (envois directs) */
  down: Map<string, number>;
  /** serveur → groupe (diffusions), en livraisons */
  toGroup: Map<string, number>;
  /** clients dont l'écriture sur le réseau a attendu */
  slow: Set<string>;
  /** diffusions à tout l'espace, en livraisons */
  toAll: number;
}

/** Agrège les événements de ]t - windowMs, t] (`events` triés par heure). */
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
