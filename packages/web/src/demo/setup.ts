/**
 * Online demo (`vite build --mode demo`): the page without a collector. Loaded by main.ts only in
 * that mode, so none of it is in the normal build.
 *
 * Arrival: the simulated game live (200 players in 20 rooms, 4 teams across them), a welcome card, the recordings on the left. `?open=crash`
 * (also `burst`, `freeze`) opens a recording right away: the link to share.
 */

import { ref, type Component } from "vue";
import type { Sockpit } from "../composables/useSockpit.js";
import { ROOMS } from "../data/generator.js";
import { createDemoTransport, type DemoMeta, type DemoTransport } from "./transport.js";
import DemoWelcome from "./DemoWelcome.vue";

/** the welcome card, until closed (for the visit) */
export const welcomeOpen = ref(true);

export interface DemoSetup {
  transport: DemoTransport;
  /** shown above the live timeline */
  welcome: Component;
  start(s: Sockpit): Promise<void>;
}

export function demoSetup(): DemoSetup {
  const transport = createDemoTransport({ dataUrl: `${import.meta.env.BASE_URL}demo-data/` });
  return {
    transport,
    welcome: DemoWelcome,
    async start(s) {
      transport.onChange = () => void s.refreshSessions();
      s.startFake(ROOMS);
      await s.refreshSessions();
      const open = new URLSearchParams(location.search).get("open") as keyof Omit<DemoMeta, "now"> | null;
      const meta = await transport.meta();
      if (open && meta && ["crash", "burst", "freeze"].includes(open)) await s.openSession(meta[open]);
    },
  };
}
