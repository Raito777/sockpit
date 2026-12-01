/**
 * Textes affichés pour un événement. Tout est du texte brut : les noms d'événements et de
 * groupes viennent des clients du jeu, la page ne les interprète jamais comme du HTML.
 */

import type { ObsEvent } from "@sockpit/protocol";

export const KIND_LABELS: Record<ObsEvent["k"], string> = {
  connect: "connexion",
  disconnect: "départ",
  join: "entrée",
  leave: "sortie",
  in: "reçu",
  out: "envoyé",
  bcast: "diffusé",
  wire: "réseau",
  trigger: "déclenché",
};

export const KINDS = Object.keys(KIND_LABELS) as ObsEvent["k"][];

/** Id de client raccourci pour la lecture (les 6 premiers caractères). */
export function short(sid: string): string {
  return sid.length > 8 ? `${sid.slice(0, 6)}…` : sid;
}

export function clock(t: number): string {
  const d = new Date(t);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** Nom de l'événement, ou rien pour les types qui n'en ont pas. */
export function eventName(e: ObsEvent): string {
  return "ev" in e && e.ev !== undefined ? e.ev : "";
}

/** Provenance → destination, en une ligne. */
export function route(e: ObsEvent): string {
  switch (e.k) {
    case "in":
      return `${short(e.sid)} → serveur`;
    case "out":
      return `serveur → ${short(e.sid)}`;
    case "bcast": {
      const from = e.from === "server" ? "serveur" : short(e.from);
      const to = e.groups.length ? e.groups.map(short).join(", ") : "tous";
      return `${from} → ${to} (${e.n})`;
    }
    case "join":
      return `${short(e.sid)} entre dans ${short(e.group)}`;
    case "leave":
      return `${short(e.sid)} sort de ${short(e.group)}`;
    case "connect":
      return e.label ? `${short(e.sid)} (${e.label})` : short(e.sid);
    case "disconnect":
      return `${short(e.sid)} : ${e.reason}${e.unsent ? `, ${e.unsent} paquets jamais écrits` : ""}`;
    case "wire":
      return `${short(e.sid)} : ${e.packets} paquets écrits après ${e.waitMs} ms`;
    case "trigger":
      return `${e.source} : ${e.reason}`;
  }
}

export function sizeText(e: ObsEvent): string {
  return "bytes" in e ? `${e.bytes} o` : "";
}

/** Taille lisible : « 820 Ko », « 4,2 Mo », « 48 Mo », « 1,3 Go » (au moins 1 Ko si non nulle). */
export function formatBytes(n: number): string {
  const f = (v: number) => new Intl.NumberFormat("fr-FR", { maximumFractionDigits: v < 10 ? 1 : 0 }).format(v);
  if (n <= 0) return "0 Ko";
  if (n < 1024 * 1024) return `${f(Math.max(1, n / 1024))} Ko`;
  if (n < 1024 ** 3) return `${f(n / 1024 ** 2)} Mo`;
  return `${f(n / 1024 ** 3)} Go`;
}
