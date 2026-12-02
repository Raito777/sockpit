import { mount, type ComponentMountingOptions } from "@vue/test-utils";
import { defineComponent, effectScope, h, type Component } from "vue";
import type { Batch } from "@sockpit/protocol";
import { provideSockpit, useSockpit, type Sockpit } from "../src/composables/useSockpit.js";
import { provideRecordingActions } from "../src/features/recordings/actions.js";
import { FakeGame, SMALL } from "../src/data/generator.js";

// happy-dom does no layout: virtualized lists measure an 800 × 600 area.
for (const [prop, value] of [["offsetHeight", 600], ["offsetWidth", 800], ["clientHeight", 600], ["clientWidth", 800]] as const) {
  Object.defineProperty(HTMLElement.prototype, prop, { configurable: true, get: () => value });
}

/** A page state in its own scope (stopped by `stop`). */
export function page(): { s: Sockpit; stop: () => void } {
  const scope = effectScope();
  const s = scope.run(() => useSockpit())!;
  return { s, stop: () => scope.stop() };
}

/** Mounts a feature component under a page state, as the App gives it. */
export function mountInPage<C extends Component>(component: C, s: Sockpit, options: ComponentMountingOptions<C> = {}) {
  const Host = defineComponent({
    setup(_, { attrs }) {
      provideSockpit(s);
      provideRecordingActions(s);
      return () => h(component as Component, attrs);
    },
  });
  return mount(Host, { attachTo: document.body, ...(options as object) });
}

export function fakeBatches(seconds: number): Batch[] {
  const game = new FakeGame(SMALL);
  const out: Batch[] = [];
  for (let t = 100; t <= seconds * 1000; t += 100) out.push(game.next(t));
  return out;
}

export const agent = { id: "a", host: "h", pid: 1, lib: "socket.io" };
export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
