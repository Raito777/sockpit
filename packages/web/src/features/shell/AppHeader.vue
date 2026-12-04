<script setup lang="ts">
/**
 * Header: logo, name, the Live / Replay switch (the most important state, the most
 * visible), then what is on screen (title slot), status and actions.
 */
import { computed } from "vue";
import { useSockpitContext } from "../../composables/useSockpit.js";
import { SpButton, SpLogo, SpSegmented, type SegmentedOption } from "../../ui/index.js";

const { showMode = true } = defineProps<{ /** hide the Live / Replay switch (sign-in, errors) */ showMode?: boolean }>();
defineSlots<{ default?(): unknown; status?(): unknown; actions?(): unknown }>();

const s = useSockpitContext();
const about = s.library.transport.about;

type Mode = "live" | "replay";
const mode = computed<Mode>({
  get: () => (s.screen.value === "replay" ? "replay" : "live"),
  set: (m) => {
    if (m === "live") s.goLive();
    else {
      // Replay: the newest recording.
      const newest = [...s.library.sessions.value].filter((x) => x.endedAt !== null).sort((a, b) => b.startedAt - a.startedAt)[0];
      if (newest) void s.openSession(newest.id);
    }
  },
});

const options = computed<SegmentedOption<Mode>[]>(() => {
  const noLive = s.screen.value === "disconnected" || s.screen.value === "waiting" || s.screen.value === "unreachable";
  return [
    { value: "live", label: "Live", dot: noLive ? "var(--color-text-faint)" : "var(--color-live)", tone: noLive ? undefined : "live", disabled: s.screen.value === "unreachable" },
    { value: "replay", label: "Replay", disabled: !s.library.sessions.value.some((x) => x.endedAt !== null) },
  ];
});
</script>

<template>
  <header class="header">
    <div class="brand">
      <SpLogo :size="30" />
      <span class="name">Sockpit</span>
      <span v-if="about" class="fake">{{ about.badge }}</span>
      <span v-else-if="s.source.value === 'fake'" class="fake">Fake data</span>
    </div>
    <SpSegmented v-if="showMode" v-model="mode" label="Mode" :options="options" />
    <div class="title"><slot /></div>
    <slot name="status" />
    <div v-if="$slots.actions" class="actions"><slot name="actions" /></div>
    <SpButton v-if="about" variant="solid" size="sm" :href="about.installUrl" target="_blank" rel="noopener">Install Sockpit</SpButton>
    <SpButton v-if="s.connection.authRequired.value" variant="ghost" size="sm" @click="s.logout()">Sign out</SpButton>
  </header>
</template>

<style scoped>
.header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-8);
  padding: var(--space-6) var(--space-10);
  border-bottom: 1px solid var(--color-border);
}
.brand {
  display: flex;
  align-items: center;
  gap: var(--space-5);
}
.name {
  font-size: 19px;
  font-weight: var(--weight-bold);
  letter-spacing: 0.01em;
}
.fake {
  padding: 1px 8px;
  border-radius: var(--radius-lg);
  background: var(--color-repeat-bg);
  color: var(--color-repeat-text);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
}
.title {
  flex: 1;
  min-width: 260px;
}
.actions {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
</style>
