<script setup lang="ts">
/**
 * The map at the playhead's time, with its legend; "Open full map" shows it across the window
 * (Escape closes it). Clicking a player or a group filters the console on it.
 */
import { computed, ref } from "vue";
import { useSockpitContext } from "../../composables/useSockpit.js";
import { clock } from "../../data/describe.js";
import { SpButton, SpIcon, SpPanel } from "../../ui/index.js";
import NetworkMap from "./NetworkMap.vue";

const s = useSockpitContext();
const full = ref(false);
const fullEl = ref<HTMLDialogElement | null>(null);

const title = computed(() => (s.live.value ? "Map, now" : `Map at ${clock(s.cursor.value ?? 0)}`));

function filterOn(prefix: "player" | "group", id: string) {
  s.filters.query.value = `${prefix}:${id}`;
}

function openFull() {
  full.value = true;
  requestAnimationFrame(() => fullEl.value?.showModal?.());
}
function closeFull() {
  fullEl.value?.close?.();
  full.value = false;
}

const LEGEND = [
  { label: "received", style: "solid", color: "var(--kind-in)" },
  { label: "broadcast", style: "dashed", color: "var(--kind-bcast)" },
  { label: "sent", style: "dotted", color: "var(--kind-out)" },
  { label: "join / leave", style: "solid", color: "var(--kind-group)" },
  { label: "slow write", style: "solid", color: "var(--kind-wire)" },
] as const;
</script>

<template>
  <SpPanel :title="title" flush class="map-panel">
    <template #actions>
      <SpButton variant="ghost" size="sm" @click="openFull"><SpIcon name="expand" :size="14" />Open full map</SpButton>
    </template>
    <div class="area">
      <NetworkMap
        v-if="!full"
        :recording="s.recording.value"
        :version="s.version.value"
        :cursor="s.cursor.value"
        :selected="s.selected.value"
        :live="s.live.value"
        :playing="s.playing.value"
        :speed="s.speed.value"
        @select-client="(sid: string) => filterOn('player', sid)"
        @select-group="(g: string) => filterOn('group', g)"
      />
    </div>
    <ul class="legend">
      <li v-for="l in LEGEND" :key="l.label"><i :style="`border-top-style: ${l.style}; border-top-color: ${l.color}`" />{{ l.label }}</li>
      <li><i class="ring" />player in several groups</li>
    </ul>

    <dialog v-if="full" ref="fullEl" class="full" aria-label="Full map" @close="full = false">
      <div class="full-head">
        <h2>{{ title }}</h2>
        <SpButton variant="outline" size="sm" @click="closeFull">Close</SpButton>
      </div>
      <div class="full-area">
        <NetworkMap
          :recording="s.recording.value"
          :version="s.version.value"
          :cursor="s.cursor.value"
          :selected="s.selected.value"
          :live="s.live.value"
          :playing="s.playing.value"
          :speed="s.speed.value"
          @select-client="(sid: string) => filterOn('player', sid)"
          @select-group="(g: string) => filterOn('group', g)"
        />
      </div>
    </dialog>
  </SpPanel>
</template>

<style scoped>
.map-panel {
  min-height: 340px;
}
.area {
  flex: 1;
  min-height: 300px;
  position: relative;
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-8);
  padding: var(--space-4) var(--space-7) var(--space-6);
  list-style: none;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.legend li {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}
.legend i {
  width: 14px;
  border-top-width: 2px;
}
.legend i.ring {
  width: 9px;
  height: 9px;
  border: 1px solid var(--color-text-secondary);
  border-radius: 50%;
}
.full {
  width: calc(100vw - 48px);
  height: calc(100vh - 48px);
  max-width: none;
  max-height: none;
  padding: 0;
  border: 0;
  border-radius: var(--radius-xl);
  background: var(--color-surface);
  color: var(--color-text);
  box-shadow: var(--shadow-popover);
}
.full[open] {
  display: flex;
  flex-direction: column;
}
.full::backdrop {
  background: var(--color-overlay);
}
.full-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-6) var(--space-8);
  border-bottom: 1px solid var(--color-border);
}
.full-head h2 {
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
}
.full-area {
  position: relative;
  flex: 1;
  min-height: 0;
}
</style>
