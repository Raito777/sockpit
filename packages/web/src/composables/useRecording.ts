/**
 * The recording shown by the page (live feed, fake game or replayed session).
 *
 * The recording holds hundreds of thousands of events: it stays outside Vue's deep reactivity
 * (`shallowRef` + `markRaw`), and views watch `version`, incremented with each batch.
 */

import { markRaw, ref, shallowRef } from "vue";
import type { Batch, ObsEvent } from "@sockpit/protocol";
import { Recording } from "../data/recording.js";

export type IngestListener = (added: ObsEvent[], info: { evicted: boolean; outOfOrder: boolean }) => void;

export function useRecording(maxEvents?: number) {
  const recording = shallowRef(markRaw(new Recording(maxEvents)));
  /** incremented with each batch: views read the recording again */
  const version = ref(0);
  const listeners = new Set<IngestListener>();
  const resetListeners = new Set<() => void>();

  function ingest(batch: Batch) {
    const rec = recording.value;
    const before = rec.evicted;
    const lastT = rec.events.length ? rec.events[rec.events.length - 1].t : -Infinity;
    const added = rec.ingest(batch);
    const info = { evicted: rec.evicted !== before, outOfOrder: added.length > 0 && added[0].t < lastT };
    for (const l of listeners) l(added, info);
    version.value++;
  }

  /** Starts an empty recording. */
  function reset() {
    recording.value = markRaw(new Recording(maxEvents));
    for (const l of resetListeners) l();
    version.value++;
  }

  /** Called after each batch with the events it added. */
  const onIngest = (l: IngestListener) => listeners.add(l);
  /** Called when the recording is replaced by an empty one. */
  const onReset = (l: () => void) => resetListeners.add(l);

  return { recording, version, ingest, reset, onIngest, onReset };
}

export type RecordingStore = ReturnType<typeof useRecording>;
