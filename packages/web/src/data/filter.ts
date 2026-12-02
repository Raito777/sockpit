/**
 * Console filters: event kinds, then text (substrings, case-insensitive).
 *
 * The page has a single search field; `parseQuery` turns what is typed into fields:
 *   group:g-e4c7   player:KNw (or client:)   event:move (or ev:)   anything else: any of them.
 */

import type { ObsEvent } from "@sockpit/protocol";

export interface Filter {
  kinds: Set<ObsEvent["k"]>;
  client: string;
  group: string;
  name: string;
  /** words without a prefix: found in the player, a group or the event name */
  text: string;
}

export function emptyFilter(kinds: Iterable<ObsEvent["k"]>): Filter {
  return { kinds: new Set(kinds), client: "", group: "", name: "", text: "" };
}

const PREFIXES: Record<string, "client" | "group" | "name"> = {
  group: "group",
  player: "client",
  client: "client",
  event: "name",
  ev: "name",
};

/** Search text → fields of the filter. Several words of the same field: the last one wins. */
export function parseQuery(query: string): Pick<Filter, "client" | "group" | "name" | "text"> {
  const out = { client: "", group: "", name: "", text: "" };
  const free: string[] = [];
  for (const word of query.trim().split(/\s+/)) {
    if (!word) continue;
    const m = /^([a-z]+):(.*)$/i.exec(word);
    const field = m ? PREFIXES[m[1].toLowerCase()] : undefined;
    if (field) out[field] = m![2];
    else free.push(word);
  }
  out.text = free.join(" ");
  return out;
}

const has = (value: string | undefined, needle: string) => value !== undefined && value.toLowerCase().includes(needle);

function hasClient(e: ObsEvent, needle: string): boolean {
  return (
    ("sid" in e && has(e.sid, needle)) ||
    (e.k === "connect" && has(e.label, needle)) ||
    (e.k === "bcast" && (has(e.from, needle) || e.groups.some((g) => has(g, needle))))
  );
}

function hasGroup(e: ObsEvent, needle: string): boolean {
  return ((e.k === "join" || e.k === "leave") && has(e.group, needle)) || (e.k === "bcast" && e.groups.some((g) => has(g, needle)));
}

const hasName = (e: ObsEvent, needle: string) => "ev" in e && has(e.ev, needle);

export function matches(e: ObsEvent, f: Filter): boolean {
  if (!f.kinds.has(e.k)) return false;
  const client = f.client.trim().toLowerCase();
  if (client && !hasClient(e, client)) return false;
  const group = f.group.trim().toLowerCase();
  if (group && !hasGroup(e, group)) return false;
  const name = f.name.trim().toLowerCase();
  if (name && !hasName(e, name)) return false;
  const text = f.text.trim().toLowerCase();
  if (text) {
    for (const word of text.split(/\s+/)) {
      if (!hasClient(e, word) && !hasGroup(e, word) && !hasName(e, word) && !(e.k === "trigger" && has(e.reason, word))) return false;
    }
  }
  return true;
}
