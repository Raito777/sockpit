<script setup lang="ts">
/** First connection to the collector: what is happening, step by step (usually under a second). */
import { computed } from "vue";
import { useSockpitContext } from "../../composables/useSockpit.js";
import { SpChecklist, type ChecklistItem } from "../../ui/index.js";
import { collectorAddress } from "./commands.js";

const s = useSockpitContext();
const items = computed<ChecklistItem[]>(() => {
  const open = s.source.value === "live";
  return [
    { key: "page", label: "Page loaded", state: "done" },
    { key: "live", label: "Opening the live channel to", detail: collectorAddress(), state: open ? "done" : "active" },
    { key: "history", label: "Loading the last 30 seconds of traffic", state: open ? "active" : "pending" },
    { key: "list", label: "Listing recordings", state: "pending" },
  ];
});
</script>

<template>
  <section class="connecting" aria-labelledby="connecting-title">
    <h1 id="connecting-title">Connecting to the collector</h1>
    <SpChecklist :items="items" class="list" />
    <p class="note">Usually under a second. If this stays here for more than 10 seconds, Sockpit says what to check.</p>
  </section>
  <div class="ghost tall" aria-hidden="true" />
  <div class="ghosts" aria-hidden="true">
    <div class="ghost" />
    <div class="ghost wide" />
  </div>
</template>

<style scoped>
.connecting {
  padding: 22px var(--space-12);
  border-radius: var(--radius-xl);
  background: var(--color-surface);
  box-shadow: var(--shadow-panel);
}
h1 {
  font-size: 22px;
  font-weight: var(--weight-semibold);
}
.list {
  margin-top: var(--space-8);
}
.note {
  margin-top: 18px;
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
.ghost {
  flex: 1 1 360px;
  min-height: 300px;
  border-radius: var(--radius-xl);
  background: var(--color-surface);
}
.ghost.tall {
  flex: none;
  min-height: 112px;
}
.ghost.wide {
  flex: 1.35 1 420px;
}
.ghosts {
  flex: 1;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-7);
}
</style>
