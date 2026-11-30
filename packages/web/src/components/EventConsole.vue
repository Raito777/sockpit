<script setup lang="ts">
/**
 * Console des messages : liste virtualisée (TanStack Virtual), suit le curseur de la frise.
 * Tout est affiché comme du texte ({{ }}), jamais comme du HTML : les noms viennent des clients.
 */
import { computed, ref, watch } from "vue";
import { useVirtualizer } from "@tanstack/vue-virtual";
import type { ObsEvent } from "@sockpit/protocol";
import { KIND_LABELS, clock, eventName, route, sizeText } from "../data/describe.js";

const props = defineProps<{
  events: ObsEvent[];
  /** change à chaque lot (la liste est modifiée sur place) */
  version: number;
  /** indice de l'événement au curseur */
  activeIndex: number;
  selected: ObsEvent | null;
  live: boolean;
}>();
const emit = defineEmits<{ select: [e: ObsEvent] }>();

const ROW = 26;
const scroller = ref<HTMLElement | null>(null);

const virtualizer = useVirtualizer(
  computed(() => {
    void props.version;
    // Relu une fois l'élément monté : sans lui, aucune ligne n'est calculée.
    void scroller.value;
    return {
      count: props.events.length,
      getScrollElement: () => scroller.value,
      estimateSize: () => ROW,
      overscan: 12,
      // Taille de départ, avant la première mesure (et dans les tests, sans mise en page).
      initialRect: { width: 800, height: 600 },
    };
  }),
);

const rows = computed(() => {
  void props.version;
  return virtualizer.value.getVirtualItems().map((v) => ({ key: v.index, start: v.start, index: v.index, e: props.events[v.index] }));
});
const total = computed(() => virtualizer.value.getTotalSize());

watch(
  () => [props.activeIndex, props.version, props.live] as const,
  ([i]) => {
    if (i >= 0 && i < props.events.length) virtualizer.value.scrollToIndex(i, { align: props.live ? "end" : "center" });
  },
  { flush: "post" },
);
</script>

<template>
  <div class="console">
    <div class="head" role="row">
      <span>heure</span><span>type</span><span>nom</span><span>de → vers</span><span class="num">taille</span>
    </div>
    <div ref="scroller" class="scroller" role="list" aria-label="Messages">
      <div :style="{ height: `${total}px`, position: 'relative' }">
        <div
          v-for="r in rows"
          :key="r.key"
          class="row"
          role="listitem"
          :class="[`k-${r.e.k}`, { active: r.index === activeIndex, selected: r.e === selected }]"
          :style="{ transform: `translateY(${r.start}px)` }"
          @click="emit('select', r.e)"
        >
          <span class="t">{{ clock(r.e.t) }}</span>
          <span class="k">{{ KIND_LABELS[r.e.k] }}</span>
          <span class="ev">{{ eventName(r.e) }}</span>
          <span class="route">{{ route(r.e) }}</span>
          <span class="num">{{ sizeText(r.e) }}</span>
        </div>
      </div>
    </div>
    <p v-if="!events.length" class="empty">Aucun message pour ces filtres.</p>
  </div>
</template>

<style scoped>
.console { display: flex; flex-direction: column; min-height: 0; height: 100%; border: 1px solid var(--line); border-radius: 6px; overflow: hidden; }
.head, .row { display: grid; grid-template-columns: 7.5em 6.5em 9em 1fr 5em; gap: 8px; padding: 0 8px; align-items: center; }
.head { font-size: 12px; color: var(--muted); height: 26px; border-bottom: 1px solid var(--line); background: var(--panel); }
.scroller { flex: 1; overflow: auto; min-height: 0; contain: strict; }
.row { position: absolute; left: 0; right: 0; height: 26px; font-size: 13px; cursor: pointer; white-space: nowrap; }
.row span { overflow: hidden; text-overflow: ellipsis; }
.row:hover { background: var(--hover); }
.row.active { box-shadow: inset 3px 0 0 var(--accent); }
.row.selected { background: var(--selected); }
.t { font-variant-numeric: tabular-nums; color: var(--muted); }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.k { font-weight: 600; }
.k-in .k { color: #1c7ed6; }
.k-out .k { color: #ae3ec9; }
.k-bcast .k { color: #f08c00; }
.k-wire .k, .k-disconnect .k { color: #e03131; }
.k-trigger { background: rgba(224, 49, 49, .12); }
.empty { padding: 12px; color: var(--muted); }
</style>
