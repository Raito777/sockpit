/** Filtres de la console : types d'événement, client, groupe, nom (sous-chaînes, sans casse). */

import type { ObsEvent } from "@sockpit/protocol";

export interface Filter {
  kinds: Set<ObsEvent["k"]>;
  client: string;
  group: string;
  name: string;
}

export function emptyFilter(kinds: Iterable<ObsEvent["k"]>): Filter {
  return { kinds: new Set(kinds), client: "", group: "", name: "" };
}

const has = (value: string | undefined, needle: string) => value !== undefined && value.toLowerCase().includes(needle);

export function matches(e: ObsEvent, f: Filter): boolean {
  if (!f.kinds.has(e.k)) return false;
  const client = f.client.trim().toLowerCase();
  if (client) {
    const ok =
      ("sid" in e && has(e.sid, client)) ||
      (e.k === "connect" && has(e.label, client)) ||
      (e.k === "bcast" && (has(e.from, client) || e.groups.some((g) => has(g, client))));
    if (!ok) return false;
  }
  const group = f.group.trim().toLowerCase();
  if (group) {
    const ok = ((e.k === "join" || e.k === "leave") && has(e.group, group)) || (e.k === "bcast" && e.groups.some((g) => has(g, group)));
    if (!ok) return false;
  }
  const name = f.name.trim().toLowerCase();
  if (name && !("ev" in e && has(e.ev, name))) return false;
  return true;
}
