/**
 * Messages from the collector to the page (WebSocket `/live`). The collector does not transform
 * batches: the page receives format v1 as the module sent it.
 */

import type { AgentInfo, Batch, Counters } from "@sockpit/protocol";
import type { SessionInfo, StorageInfo } from "./sessions.js";

export type { SessionInfo, StorageInfo };

export interface AgentSummary {
  agent: AgentInfo;
  /** reception time of the last batch (ms) */
  lastSeen: number;
  mode: Batch["mode"];
  batches: number;
  events: number;
  /** lost events reported by the module */
  dropped: number;
  /** gaps in batch numbers (batches lost on the way) */
  gaps: number;
  lastCounters?: Counters;
}

export type LiveMessage =
  /** on open: known agents and the last seconds of the black box */
  | {
      type: "hello"; t: number; agents: AgentSummary[]; history: Batch[]; blackBoxMs: number; sessions: SessionInfo[]; storage: StorageInfo;
      /** sessions kept before the oldest (not kept) is replaced */
      maxSessions: number;
      /** MCP server: open, and whether it needs a token */
      mcp: { enabled: boolean; token: boolean };
    }
  /** the session list changed (created, ended, deleted), or every 2 s during a recording (size) */
  | { type: "sessions"; t: number; sessions: SessionInfo[]; storage: StorageInfo }
  /** batches received since the previous message (sent every 100 ms at most) */
  | { type: "batches"; t: number; batches: Batch[] }
  /** the page can't keep up (slow network, background tab): batches not sent */
  | { type: "lag"; t: number; skipped: number };
