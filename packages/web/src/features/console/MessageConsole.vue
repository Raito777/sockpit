<script setup lang="ts">
/**
 * The messages: one search field, then a virtualized list (two lines per message: time, kind and
 * event, size; then from → to). It follows the playhead; live, the newest message is on top.
 *
 * A listbox: Tab enters it, ↑ ↓ choose a message (shown in the inspector), Home / End go to the
 * ends. Everything is text ({{ }}), never HTML: names come from the game's clients.
 */
import { computed, ref, useId, watch } from "vue";
import { useVirtualizer } from "@tanstack/vue-virtual";
import type { ObsEvent } from "@sockpit/protocol";
import { useSockpitContext } from "../../composables/useSockpit.js";
import { clock, eventName, route, sizeText } from "../../data/describe.js";
import { KIND_COLOR, KIND_NAMES } from "../../data/kinds.js";
import { indexAt } from "../../data/recording.js";
import { SpPanel, SpSearch } from "../../ui/index.js";
import { num } from "../recordings/format.js";

const { newestFirst = false } = defineProps<{ newestFirst?: boolean }>();

const s = useSockpitContext();
const ROW = 46;
const listId = useId();
const scroller = ref<HTMLElement | null>(null);
const search = ref<InstanceType<typeof SpSearch> | null>(null);

/** read through `version`: the list is modified in place */
const list = () => (void s.version.value, s.filtered.value);
const count = computed(() => list().length);
/** position on screen → index in the list */
const at = (i: number) => (newestFirst ? count.value - 1 - i : i);

const virtualizer = useVirtualizer(
  computed(() => {
    void s.version.value;
    void scroller.value;
    return {
      count: count.value,
      getScrollElement: () => scroller.value,
      estimateSize: () => ROW,
      overscan: 10,
      initialRect: { width: 600, height: 400 },
    };
  }),
);

const rows = computed(() => {
  void s.version.value;
  return virtualizer.value.getVirtualItems().map((v) => {
    const e = list()[at(v.index)];
    return { key: v.index, start: v.start, index: v.index, e };
  });
});
const total = computed(() => virtualizer.value.getTotalSize());

const selectedPos = computed(() => {
  const sel = s.selected.value;
  if (!sel) return -1;
  const l = list();
  let i = indexAt(l, sel.t);
  while (i < l.length && l[i] !== sel && l[i].t === sel.t) i++;
  if (l[i] !== sel) i = -1;
  return i < 0 ? -1 : newestFirst ? count.value - 1 - i : i;
});
const activePos = computed(() => {
  const i = s.cursorIndex.value;
  return i < 0 ? -1 : newestFirst ? count.value - 1 - i : i;
});
const rowId = (pos: number) => `${listId}-r${pos}`;

watch(
  () => [activePos.value, s.version.value, s.live.value] as const,
  ([pos, , live]) => {
    if (pos < 0 || pos >= count.value) return;
    // Live, newest first: stay at the top (unless the user scrolled away to read).
    if (live && newestFirst) {
      if ((scroller.value?.scrollTop ?? 0) < ROW * 2) virtualizer.value.scrollToOffset(0);
      return;
    }
    virtualizer.value.scrollToIndex(pos, { align: live ? "end" : "center" });
  },
  { flush: "post" },
);

function pick(e: ObsEvent) {
  s.select(e);
}

function onKey(ev: KeyboardEvent) {
  const n = count.value;
  if (!n) return;
  const cur = selectedPos.value >= 0 ? selectedPos.value : Math.max(0, activePos.value);
  let next: number | undefined;
  if (ev.key === "ArrowDown") next = Math.min(n - 1, cur + 1);
  else if (ev.key === "ArrowUp") next = Math.max(0, cur - 1);
  else if (ev.key === "Home") next = 0;
  else if (ev.key === "End") next = n - 1;
  else if (ev.key === "PageDown") next = Math.min(n - 1, cur + 10);
  else if (ev.key === "PageUp") next = Math.max(0, cur - 10);
  if (next === undefined) return;
  ev.preventDefault();
  pick(list()[at(next)]);
  virtualizer.value.scrollToIndex(next, { align: "auto" });
}

const isError = (e: ObsEvent) => e.k === "trigger";
defineExpose({ focusSearch: () => search.value?.focus() });
</script>

<template>
  <SpPanel label="Messages" flush class="console">
    <template #header>
      <SpSearch ref="search" v-model="s.filters.query.value" class="search" label="Filter messages" placeholder="Player, group or event — try group:g-e4c7" />
      <span class="count" aria-live="polite">{{ num(count) }}<span class="visually-hidden"> messages</span></span>
    </template>

    <div class="cols" aria-hidden="true">
      <span>Time</span><span>Kind · event, then from → to</span><span class="right">Size</span>
    </div>
    <div
      ref="scroller"
      class="scroller"
      role="listbox"
      tabindex="0"
      :aria-label="newestFirst ? 'Messages, newest first' : 'Messages around the playhead'"
      :aria-activedescendant="selectedPos >= 0 ? rowId(selectedPos) : undefined"
      @keydown="onKey"
    >
      <div class="inner" :style="{ height: `${total}px` }">
        <div
          v-for="r in rows"
          :id="rowId(r.index)"
          :key="r.key"
          class="row"
          role="option"
          tabindex="-1"
          :aria-selected="r.index === selectedPos"
          :class="{ active: r.index === activePos, selected: r.index === selectedPos, error: isError(r.e) }"
          :style="{ transform: `translateY(${r.start}px)` }"
          @click="pick(r.e)"
          @keydown.enter="pick(r.e)"
        >
          <span class="t">{{ clock(r.e.t) }}</span>
          <span class="what">
            <span class="dot" :style="{ background: `var(${KIND_COLOR[r.e.k]})` }" />
            <span class="kind" :style="{ color: `var(${KIND_COLOR[r.e.k]})` }">{{ KIND_NAMES[r.e.k] }}</span>
            <span class="ev">{{ eventName(r.e) }}</span>
          </span>
          <span class="size">{{ sizeText(r.e) }}</span>
          <span class="route">{{ route(r.e) }}</span>
        </div>
      </div>
    </div>
    <p v-if="!count" class="empty">No messages match these filters.</p>
  </SpPanel>
</template>

<style scoped>
.console {
  min-height: 320px;
}
.search {
  flex: 1;
}
.count {
  font-size: var(--text-md);
  color: var(--color-text-muted);
  white-space: nowrap;
}
.cols,
.row {
  display: grid;
  grid-template-columns: 92px minmax(0, 1fr) auto;
  column-gap: var(--space-5);
  padding: 0 var(--space-6);
}
.cols {
  padding-block: 7px;
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
  background: var(--color-surface-raised);
}
.right {
  text-align: right;
}
.scroller {
  flex: 1;
  min-height: 0;
  overflow: auto;
  contain: strict;
  outline-offset: -2px;
}
.inner {
  position: relative;
}
.row {
  position: absolute;
  left: 0;
  right: 0;
  height: 46px;
  align-content: center;
  row-gap: 1px;
  border-top: 1px solid var(--color-border-subtle);
  font-size: var(--text-md);
  cursor: pointer;
}
.row:hover {
  background: var(--color-surface-raised);
}
.row.active {
  box-shadow: inset 3px 0 0 var(--color-text-faint);
}
.row.error {
  background: var(--color-error-bg);
}
.row.selected {
  background: var(--color-selected-bg);
  box-shadow: inset 0 0 0 1px var(--color-selected-border);
}
.t {
  grid-row: 1 / span 2;
  align-self: start;
  padding-top: 2px;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.what {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}
.dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.kind {
  flex: none;
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
}
.ev,
.route {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.size {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  text-align: right;
  color: var(--color-text-muted);
}
.route {
  grid-column: 2 / span 2;
  color: var(--color-text-secondary);
}
.empty {
  padding: var(--space-6);
  color: var(--color-text-muted);
}
</style>
