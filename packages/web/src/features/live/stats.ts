/**
 * Live figures from the agents' latest counters (about once a second, idle or in detail):
 * players, groups, messages per second, and the agent's own cost.
 */

import type { AgentSummary } from "../../data/live.js";

/** The ceiling the agent keeps its cost under (% of one core). */
export const CPU_CEILING = 3;

export interface LiveStats {
  agents: number;
  players: number;
  groups: number;
  perSecond: number;
  /** highest cost among the agents (% of one core), when they report it */
  cpu?: number;
  /** what the agent turned off to stay under the ceiling */
  shed: string[];
  /** at least one agent sends full detail */
  detail: boolean;
}

export function liveStats(agents: readonly AgentSummary[]): LiveStats {
  const out: LiveStats = { agents: agents.length, players: 0, groups: 0, perSecond: 0, shed: [], detail: false };
  for (const a of agents) {
    if (a.mode === "detail") out.detail = true;
    const c = a.lastCounters;
    if (!c) continue;
    out.players += c.players;
    out.groups += c.groups;
    const n = c.types.reduce((sum, t) => sum + t.n, 0);
    out.perSecond += Math.round(n / Math.max(1, (c.to - c.from) / 1000));
    if (c.load) {
      out.cpu = Math.max(out.cpu ?? 0, c.load.cpu);
      for (const s of c.load.shed ?? []) if (!out.shed.includes(s)) out.shed.push(s);
    }
  }
  return out;
}

/** "1.87 % of 3 %" */
export const cpuText = (cpu: number) => `${cpu.toLocaleString("en-US", { maximumFractionDigits: 2 })} % of ${CPU_CEILING} %`;
