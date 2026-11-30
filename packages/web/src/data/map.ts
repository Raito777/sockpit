/**
 * Carte : position du serveur, des groupes (grappes en cercle) et des clients (points dans leur
 * grappe), et trafic agrégé par paire source → destination sur une fenêtre de temps.
 * Calculs purs (testables) ; le dessin est dans NetworkMap.vue (Canvas 2D).
 */

import type { ObsEvent } from "@sockpit/protocol";
import { indexAt } from "./recording.js";

export interface Point { x: number; y: number }

export interface MapLayout {
  server: Point;
  groups: Map<string, Point & { r: number }>;
  clients: Map<string, Point>;
}

/**
 * Grappes autour du serveur : sur un cercle jusqu'à 12 groupes, au-delà en spirale dans une
 * couronne (pour que 100 groupes restent lisibles). Clients en spirale dans leur grappe.
 * Un client sans groupe est placé sur un anneau intérieur. Coordonnées dans [0, 1] × [0, 1].
 */
export function layout(groups: Map<string, string[]>, loose: string[]): MapLayout {
  const server = { x: 0.5, y: 0.5 };
  const names = [...groups.keys()].sort();
  const out: MapLayout = { server, groups: new Map(), clients: new Map() };
  const n = Math.max(1, names.length);
  const inner = 0.17;
  const outer = 0.45;
  const onRing = n <= 12;
  const ring = 0.34;
  // Rayon d'une grappe : la place disponible sur le cercle, ou la part de couronne de chaque groupe.
  const r = onRing
    ? Math.min(0.11, ((Math.PI * ring) / n) * 0.9)
    : Math.sqrt((outer * outer - inner * inner) / n) * 0.42;
  names.forEach((g, i) => {
    let x: number;
    let y: number;
    if (onRing) {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      x = 0.5 + ring * Math.cos(a);
      y = 0.5 + ring * Math.sin(a);
    } else {
      // Spirale de Vogel dans la couronne [inner, outer - r] : surfaces égales.
      const lo = inner + r;
      const hi = outer - r;
      const rr = Math.sqrt(lo * lo + ((i + 0.5) / n) * (hi * hi - lo * lo));
      const a = i * 2.399963229728653;
      x = 0.5 + rr * Math.cos(a);
      y = 0.5 + rr * Math.sin(a);
    }
    const c = { x, y, r };
    out.groups.set(g, c);
    const members = groups.get(g)!;
    members.forEach((sid, k) => {
      if (out.clients.has(sid)) return; // client dans plusieurs groupes : première grappe
      const p = spiral(k, members.length);
      out.clients.set(sid, { x: c.x + p.x * r, y: c.y + p.y * r });
    });
  });
  loose.forEach((sid, k) => {
    const a = (k / Math.max(1, loose.length)) * Math.PI * 2;
    out.clients.set(sid, { x: 0.5 + 0.12 * Math.cos(a), y: 0.5 + 0.12 * Math.sin(a) });
  });
  return out;
}

/** Spirale de Vogel : n points répartis dans le disque unité. */
function spiral(k: number, n: number): Point {
  const rr = Math.sqrt((k + 0.5) / Math.max(1, n));
  const a = k * 2.399963229728653;
  return { x: rr * Math.cos(a) * 0.9, y: rr * Math.sin(a) * 0.9 };
}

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
        const c = group(g) ?? client(g);
        if (!c) continue;
        h.segments.push([L.server, c]);
        if ("r" in c) h.rings.push(c as Point & { r: number });
        else h.points.push(c);
      }
      // Tout l'espace : toutes les grappes.
      if (e.groups.length === 0) for (const c of L.groups.values()) { h.segments.push([L.server, c]); h.rings.push(c); }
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
