/**
 * Messages from the collector to the page (WebSocket `/live`): same shape as
 * packages/collector/src/live.ts (the collector does not transform the module's batches).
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

/** Session recorded by the collector (packages/collector/src/sessions.ts). */
export interface SessionInfo {
  id: number;
  name: string;
  /** "freeze": frozen black box; "manual": recorded until stopped; "trigger": around a trigger */
  kind: "freeze" | "manual" | "trigger";
  /** who started it: the page or the API, the module (trigger), an AI (MCP) */
  origin?: "user" | "trigger" | "mcp";
  reason: string | null;
  startedAt: number;
  endedAt: number | null;
  until: number | null;
  batches: number;
  events: number;
  /** false: session from a previous version, still being converted */
  indexed?: boolean;
  /** space taken in the file (bytes), estimated in proportion to events */
  bytes?: number;
  /**
   * occurrences of the triggers this session recorded, later repeats included: an error that keeps
   * coming back is recorded once, then counted; first and last occurrence (ms)
   */
  occurrences?: number;
  firstTriggerAt?: number | null;
  lastTriggerAt?: number | null;
  /** kept: never replaced by newer recordings (set by hand, or by exporting it) */
  kept?: boolean;
  /** activity over the recording: messages per slice, scaled 0–1 (list's small curve) */
  profile?: number[];
  /** players and groups seen during the recording */
  players?: number;
  groups?: number;
}

/** Size of the sessions file (packages/collector/src/sessions.ts). */
export interface StorageInfo {
  /** SQLite file and its journal, in bytes */
  fileBytes: number;
  /** free space (deleted sessions), reused by the next ones */
  freeBytes: number;
}

export type LiveMessage =
  | {
      type: "hello"; t: number; agents: AgentSummary[]; history: Batch[]; blackBoxMs: number; sessions: SessionInfo[]; storage?: StorageInfo;
      /** sessions kept before the oldest (not kept) is replaced */
      maxSessions?: number;
      /** MCP server: open, and whether it needs a token */
      mcp?: { enabled: boolean; token: boolean };
    }
  | { type: "sessions"; t: number; sessions: SessionInfo[]; storage?: StorageInfo }
  | { type: "batches"; t: number; batches: Batch[] }
  | { type: "lag"; t: number; skipped: number };
