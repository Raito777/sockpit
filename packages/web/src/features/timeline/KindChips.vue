<script setup lang="ts">
/** The legend of the timeline is also the filter of the console: one chip per kind, with its count. */
import { useSockpitContext } from "../../composables/useSockpit.js";
import { KIND_GROUPS } from "../../data/kinds.js";
import { SpChip } from "../../ui/index.js";
import { num } from "../recordings/format.js";

const s = useSockpitContext();
const f = s.filters;
</script>

<template>
  <div class="chips" role="group" aria-label="Show message kinds">
    <SpChip
      v-for="g in KIND_GROUPS"
      :key="g.id"
      :pressed="f.groups.value[g.id]"
      :label="g.label"
      :color="`var(${g.color})`"
      :count="num(f.groupCount(g.id))"
      @update:pressed="(on: boolean) => f.setGroup(g.id, on)"
    />
  </div>
</template>

<style scoped>
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  flex: 1;
}
</style>
