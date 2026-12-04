<script setup lang="ts">
/**
 * Welcome card of the online demo: what this is, and the recording to open first (the 30 seconds
 * before a crash). Closing it is remembered for the visit only.
 */
import { computed } from "vue";
import { useSockpitContext } from "../composables/useSockpit.js";
import { SpButton, SpIcon } from "../ui/index.js";
import { recordingTitle } from "../features/recordings/format.js";
import { welcomeOpen as open } from "./setup.js";

const s = useSockpitContext();
const crash = computed(() =>
  s.library.sessions.value.find((x) => x.kind === "trigger" && x.reason?.includes("TypeError")) ?? s.library.sessions.value.find((x) => x.kind === "trigger"),
);
</script>

<template>
  <section v-if="open" class="welcome" aria-labelledby="welcome-title">
    <div class="text">
      <h2 id="welcome-title">This is a simulated game, running in your browser</h2>
      <p>
        Nothing is sent anywhere. Sockpit records WebSocket traffic and keeps the seconds before an error, so you can replay what led
        to it.
        <template v-if="crash">Start with the recording of a crash: <strong>{{ recordingTitle(crash) }}</strong>.</template>
      </p>
    </div>
    <div class="actions">
      <SpButton v-if="crash" variant="solid" @click="s.openSession(crash.id)">Replay the 30 s before the crash</SpButton>
      <button type="button" class="close" aria-label="Close the welcome card" @click="open = false"><SpIcon name="close" :size="14" /></button>
    </div>
  </section>
</template>

<style scoped>
.welcome {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-6) var(--space-8);
  padding: var(--space-6) var(--space-7);
  border-radius: var(--radius-lg);
  background: var(--color-surface-raised);
  box-shadow: inset 0 0 0 1px var(--color-border-strong);
}
.text {
  flex: 1 1 360px;
  min-width: 0;
}
h2 {
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
}
p {
  margin-top: var(--space-2);
  font-size: var(--text-md);
  line-height: var(--leading-relaxed);
  color: var(--color-text-secondary);
}
strong {
  color: var(--color-text);
  overflow-wrap: anywhere;
}
.actions {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
.close {
  display: inline-flex;
  padding: var(--space-3);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
}
.close:hover {
  color: var(--color-text);
}
</style>
