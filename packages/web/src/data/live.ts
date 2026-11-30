/**
 * Messages du collecteur vers la page (WebSocket `/live`) : même forme que
 * packages/collector/src/live.ts (le collecteur ne transforme pas les lots du module).
 */

import type { AgentInfo, Batch, Counters } from "@sockpit/protocol";

export interface AgentSummary {
  agent: AgentInfo;
  lastSeen: number;
  mode: Batch["mode"];
  batches: number;
  events: number;
  dropped: number;
  gaps: number;
  lastCounters?: Counters;
}

export type LiveMessage =
  | { type: "hello"; t: number; agents: AgentSummary[]; history: Batch[]; blackBoxMs: number }
  | { type: "batches"; t: number; batches: Batch[] }
  | { type: "lag"; t: number; skipped: number };
