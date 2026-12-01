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

/** Session enregistrée par le collecteur (packages/collector/src/sessions.ts). */
export interface SessionInfo {
  id: number;
  name: string;
  /** "freeze" : boîte noire figée ; "manual" : enregistrée jusqu'à l'arrêt ; "trigger" : autour d'un déclenchement */
  kind: "freeze" | "manual" | "trigger";
  /** qui l'a lancée : la page ou l'API, le module (déclenchement), une IA (MCP) */
  origin?: "user" | "trigger" | "mcp";
  reason: string | null;
  startedAt: number;
  endedAt: number | null;
  until: number | null;
  batches: number;
  events: number;
  /** false : session d'une version précédente, encore en cours de conversion */
  indexed?: boolean;
  /** place occupée dans le fichier (octets), estimée au prorata des événements */
  bytes?: number;
}

/** Taille du fichier des sessions (packages/collector/src/sessions.ts). */
export interface StorageInfo {
  /** fichier SQLite et son journal, en octets */
  fileBytes: number;
  /** place libre (sessions supprimées), réutilisée par les suivantes */
  freeBytes: number;
}

export type LiveMessage =
  | { type: "hello"; t: number; agents: AgentSummary[]; history: Batch[]; blackBoxMs: number; sessions: SessionInfo[]; storage?: StorageInfo }
  | { type: "sessions"; t: number; sessions: SessionInfo[]; storage?: StorageInfo }
  | { type: "batches"; t: number; batches: Batch[] }
  | { type: "lag"; t: number; skipped: number };
