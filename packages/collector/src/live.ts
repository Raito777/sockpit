/**
 * Messages du collecteur vers la page (WebSocket `/live`). Le collecteur ne transforme pas les
 * lots : la page reçoit le format v1 tel que le module l'a envoyé.
 */

import type { AgentInfo, Batch, Counters } from "@sockpit/protocol";
import type { SessionInfo, StorageInfo } from "./sessions.js";

export type { SessionInfo, StorageInfo };

export interface AgentSummary {
  agent: AgentInfo;
  /** heure de réception du dernier lot (ms) */
  lastSeen: number;
  mode: Batch["mode"];
  batches: number;
  events: number;
  /** événements perdus signalés par le module */
  dropped: number;
  /** trous dans les numéros de lot (lots perdus en route) */
  gaps: number;
  lastCounters?: Counters;
}

export type LiveMessage =
  /** à l'ouverture : agents connus et dernières secondes de la boîte noire */
  | { type: "hello"; t: number; agents: AgentSummary[]; history: Batch[]; blackBoxMs: number; sessions: SessionInfo[]; storage: StorageInfo }
  /** la liste des sessions a changé (création, fin, suppression), ou toutes les 2 s pendant un enregistrement (taille) */
  | { type: "sessions"; t: number; sessions: SessionInfo[]; storage: StorageInfo }
  /** lots reçus depuis le message précédent (envoyés toutes les 100 ms au plus) */
  | { type: "batches"; t: number; batches: Batch[] }
  /** la page ne suit pas (réseau lent, onglet en arrière-plan) : lots non envoyés */
  | { type: "lag"; t: number; skipped: number };
