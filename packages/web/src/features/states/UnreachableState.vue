<script setup lang="ts">
/**
 * The collector can't be reached: since when, when the next try is, what to check, and what
 * this means for the game and the recordings (nothing lost on the game's side).
 */
import { computed } from "vue";
import { useSockpitContext } from "../../composables/useSockpit.js";
import { SpButton, useClipboard, useNow } from "../../ui/index.js";
import { hms, spanText } from "../recordings/format.js";
import { collectorAddress } from "./commands.js";

const s = useSockpitContext();
const now = useNow();
const { state, copy } = useClipboard();
const address = collectorAddress();

const since = computed(() => s.connection.offlineSince.value);
const retryIn = computed(() => {
  const at = s.connection.retryAt.value;
  return at ? Math.max(0, Math.ceil((at - now.value) / 1000)) : null;
});
const trying = computed(() => {
  const t = since.value;
  const parts = [t ? `It has been trying for ${spanText(now.value - t)}` : "It is trying to connect"];
  if (retryIn.value !== null) parts.push(retryIn.value > 0 ? `and will try again in ${retryIn.value} s` : "and is trying again");
  return `${parts.join(" ")}.`;
});
const last = computed(() => s.connection.lastContact.value);
</script>

<template>
  <div class="unreachable">
    <section class="main" aria-labelledby="lost-title">
      <h1 id="lost-title">Sockpit lost the collector</h1>
      <p class="lead">The page can't reach <code>{{ address }}</code>. <span role="status">{{ trying }}</span></p>
      <div class="actions">
        <SpButton variant="solid" @click="s.connection.reconnect()">Retry now</SpButton>
        <SpButton @click="copy(address)">{{ state === "copied" ? "Address copied" : "Copy the address" }}</SpButton>
      </div>

      <h2>What to check</h2>
      <ol class="checks">
        <li>The collector process is running. Start it with <code>npm start</code> or restart the container.</li>
        <li>The address and port match. The page expects <code>{{ address }}</code>.</li>
        <li>If you set <code>SOCKPIT_TOKEN</code>, the page and the game server use the same one.</li>
      </ol>
    </section>

    <aside class="side" aria-labelledby="down-title">
      <h2 id="down-title">While it is down</h2>
      <dl>
        <div>
          <dt>Your game is not affected</dt>
          <dd>The agent never blocks it. A missing collector produces no error in the game.</dd>
        </div>
        <div>
          <dt>The last 30 seconds are still kept</dt>
          <dd>The agent holds them in memory and keeps trying to send them. If the game stops before the collector is back, they are lost.</dd>
        </div>
        <div>
          <dt>Recordings are safe but unreadable</dt>
          <dd>They live in the collector's file. They come back as soon as it does. Nothing is being recorded meanwhile.</dd>
        </div>
      </dl>
      <p v-if="last" class="last">Last contact {{ hms(last) }} · {{ spanText(now - last) }} ago</p>
    </aside>
  </div>
</template>

<style scoped>
.unreachable {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-8);
  align-items: flex-start;
}
.main,
.side {
  padding: var(--space-12);
  border-radius: var(--radius-xl);
  background: var(--color-surface);
  box-shadow: var(--shadow-panel);
}
.main {
  flex: 2 1 480px;
}
.side {
  flex: 1 1 300px;
}
h1 {
  font-size: 22px;
  font-weight: var(--weight-semibold);
}
h2 {
  margin-top: var(--space-12);
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
}
.side h2 {
  margin-top: 0;
}
.lead {
  margin-top: var(--space-4);
  line-height: var(--leading-relaxed);
  color: var(--color-text-secondary);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-5);
  margin-top: var(--space-10);
}
.checks {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  margin-top: var(--space-5);
  padding-left: var(--space-10);
  line-height: var(--leading-relaxed);
  color: var(--color-text-secondary);
}
dl {
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
  margin-top: var(--space-6);
}
dt {
  font-weight: var(--weight-semibold);
}
dd {
  margin-top: var(--space-1);
  font-size: var(--text-md);
  line-height: var(--leading-relaxed);
  color: var(--color-text-muted);
}
.last {
  margin-top: var(--space-10);
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
code {
  font-size: var(--text-md);
  color: var(--color-text);
}
</style>
