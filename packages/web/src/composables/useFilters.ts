/**
 * Console filters: the kind chips, the search field, and the events that pass them, kept up to
 * date batch by batch (a full pass only when the filter changes or the order breaks).
 * Also counts the events of each kind, for the chips.
 */

import { computed, markRaw, reactive, ref, shallowRef, watch } from "vue";
import type { ObsEvent } from "@sockpit/protocol";
import { emptyFilter, matches, parseQuery } from "../data/filter.js";
import { KINDS } from "../data/describe.js";
import { KIND_GROUPS, kindsFor, type Kind, type KindGroup } from "../data/kinds.js";
import type { RecordingStore } from "./useRecording.js";

const zeroCounts = () => Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<Kind, number>;

export function useFilters(store: RecordingStore) {
  const filter = reactive(emptyFilter(KINDS));
  /** text of the search field (group:, player:, event:, or free words) */
  const query = ref("");
  /** events that pass the filter, kept up to date batch by batch */
  const filtered = shallowRef<ObsEvent[]>(markRaw([]));
  /** events of each kind in the recording (whatever the filter) */
  const counts = shallowRef<Record<Kind, number>>(zeroCounts());

  /** Chips pressed: a chip is on when all its kinds are shown. */
  const groups = computed<Record<KindGroup, boolean>>(
    () => Object.fromEntries(KIND_GROUPS.map((g) => [g.id, g.kinds.every((k) => filter.kinds.has(k))])) as Record<KindGroup, boolean>,
  );

  function setGroup(id: KindGroup, on: boolean) {
    const next = new Set(KIND_GROUPS.filter((g) => (g.id === id ? on : groups.value[g.id])).map((g) => g.id));
    const kinds = kindsFor(next);
    filter.kinds.clear();
    for (const k of kinds) filter.kinds.add(k);
  }

  /** Count of events of a chip. */
  const groupCount = (id: KindGroup) => KIND_GROUPS.find((g) => g.id === id)!.kinds.reduce((n, k) => n + counts.value[k], 0);

  const refilter = () => {
    filtered.value = markRaw(store.recording.value.events.filter((e) => matches(e, filter)));
  };
  const recount = () => {
    const c = zeroCounts();
    for (const e of store.recording.value.events) c[e.k]++;
    counts.value = c;
  };

  watch(query, (q) => Object.assign(filter, parseQuery(q)));
  watch(() => [filter.client, filter.group, filter.name, filter.text, [...filter.kinds].join()], refilter);

  store.onIngest((added, info) => {
    if (info.evicted || info.outOfOrder) {
      refilter();
      if (info.evicted) return recount();
    } else {
      for (const e of added) if (matches(e, filter)) filtered.value.push(e);
    }
    if (!added.length) return;
    const c = { ...counts.value };
    for (const e of added) c[e.k]++;
    counts.value = c;
  });
  store.onReset(() => {
    filtered.value = markRaw([]);
    counts.value = zeroCounts();
  });

  return { filter, query, filtered, counts, groups, setGroup, groupCount };
}

export type Filters = ReturnType<typeof useFilters>;
