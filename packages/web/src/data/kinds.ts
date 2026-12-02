/**
 * Kinds of message as the page shows them: 9 kinds in the format, 5 filter chips (decision Q33).
 * Triggers (the errors) are always shown: they are what a recording is about.
 * Colours are CSS variables from the design system (src/ui/tokens.css); the Canvas map and the
 * uPlot timeline read their values with `token()`.
 */

import type { ObsEvent } from "@sockpit/protocol";
import type { TokenName } from "../ui/theme.js";

export type Kind = ObsEvent["k"];
export type KindGroup = "in" | "out" | "bcast" | "group" | "wire";

export interface KindGroupInfo {
  id: KindGroup;
  label: string;
  kinds: Kind[];
  /** CSS variable */
  color: TokenName;
  /** line pattern on the timeline and the map (colour is never the only cue) */
  dash: number[];
}

export const KIND_GROUPS: readonly KindGroupInfo[] = [
  { id: "in", label: "Received", kinds: ["in"], color: "--kind-in", dash: [] },
  { id: "out", label: "Sent", kinds: ["out"], color: "--kind-out", dash: [2, 3] },
  { id: "bcast", label: "Broadcast", kinds: ["bcast"], color: "--kind-bcast", dash: [7, 4] },
  { id: "group", label: "Join / leave", kinds: ["join", "leave", "connect", "disconnect"], color: "--kind-group", dash: [] },
  { id: "wire", label: "Network delays", kinds: ["wire"], color: "--kind-wire", dash: [] },
];

/** Kinds never filtered out. */
export const ALWAYS_SHOWN: readonly Kind[] = ["trigger"];

/** Label of each kind in the console ("Received", "Error"…). */
export const KIND_NAMES: Record<Kind, string> = {
  in: "Received",
  out: "Sent",
  bcast: "Broadcast",
  join: "Join",
  leave: "Leave",
  connect: "Connect",
  disconnect: "Disconnect",
  wire: "Network delay",
  trigger: "Error",
};

/** Colour variable of each kind. */
export const KIND_COLOR: Record<Kind, TokenName> = {
  in: "--kind-in",
  out: "--kind-out",
  bcast: "--kind-bcast",
  join: "--kind-group",
  leave: "--kind-group",
  connect: "--kind-group",
  disconnect: "--kind-group",
  wire: "--kind-wire",
  trigger: "--kind-trigger",
};

export const groupOf = (k: Kind): KindGroup | undefined => KIND_GROUPS.find((g) => g.kinds.includes(k))?.id;

/** Kinds shown when these chips are pressed. */
export function kindsFor(groups: Iterable<KindGroup>): Set<Kind> {
  const on = new Set(groups);
  const kinds = new Set<Kind>(ALWAYS_SHOWN);
  for (const g of KIND_GROUPS) if (on.has(g.id)) for (const k of g.kinds) kinds.add(k);
  return kinds;
}
