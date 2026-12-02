/**
 * The selected message (inspector) and the message at the cursor (console).
 */

import { computed, shallowRef } from "vue";
import type { ObsEvent } from "@sockpit/protocol";
import { indexAt } from "../data/recording.js";
import type { Filters } from "./useFilters.js";
import type { Playback } from "./usePlayback.js";
import type { RecordingStore } from "./useRecording.js";

export function useSelection(store: RecordingStore, filters: Filters, playback: Playback) {
  const selected = shallowRef<ObsEvent | null>(null);

  /** Selects a message and puts the cursor on it. */
  function select(e: ObsEvent | null) {
    selected.value = e;
    if (e) playback.seek(e.t);
  }

  /** Index, in the filtered list, of the event at the cursor (the last one when live). */
  const cursorIndex = computed(() => {
    void store.version.value;
    const list = filters.filtered.value;
    const { live, cursor } = playback;
    if (live.value || cursor.value === null) return list.length - 1;
    const i = Math.min(list.length - 1, Math.max(0, indexAt(list, cursor.value)));
    // Selected message: that one, not the first of the same millisecond.
    const sel = selected.value;
    if (sel && sel.t === cursor.value) for (let j = i; j < list.length && list[j].t === sel.t; j++) if (list[j] === sel) return j;
    return i;
  });

  /** Selects the previous or next message of the console (← → keys). */
  function selectNext(delta: number) {
    const list = filters.filtered.value;
    if (!list.length) return;
    const from = selected.value ? list.indexOf(selected.value) : -1;
    const base = from >= 0 ? from : cursorIndex.value;
    select(list[Math.min(list.length - 1, Math.max(0, base + delta))]);
  }

  store.onReset(() => (selected.value = null));

  return { selected, select, selectNext, cursorIndex };
}

export type Selection = ReturnType<typeof useSelection>;
