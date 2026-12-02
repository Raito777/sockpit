/**
 * Time on screen: following live, held at a moment, or playing (slow motion, fast forward).
 * The cursor drives the console, the map and the inspector.
 */

import { getCurrentScope, onScopeDispose, ref } from "vue";
import type { RecordingStore } from "./useRecording.js";

const PLAY_TICK_MS = 50;

export function usePlayback(store: RecordingStore, options: { isReplay: () => boolean }) {
  /** live: the cursor follows the last event; held: it stays where it was put */
  const live = ref(true);
  /** cursor time (ms); null = end of the recording */
  const cursor = ref<number | null>(null);
  const playing = ref(false);
  /** playback speed: 1 = real time */
  const speed = ref(1);
  let player: ReturnType<typeof setInterval> | undefined;

  const events = () => store.recording.value.events;
  const first = () => (events().length ? events()[0].t : null);
  const last = () => (events().length ? events()[events().length - 1].t : null);

  function seek(t: number) {
    live.value = false;
    cursor.value = t;
  }

  /** Follows live again (live feed or fake game). */
  function follow() {
    stopPlay();
    live.value = true;
    cursor.value = null;
  }

  /** Holds the view at the last event ("Hold the view"). */
  function hold() {
    if (!live.value) return;
    seek(last() ?? Date.now());
  }

  /** Moves the cursor by `ms`, within the recording. */
  function step(ms: number) {
    const lo = first();
    const hi = last();
    if (lo === null || hi === null) return;
    const from = live.value || cursor.value === null ? hi : cursor.value;
    seek(Math.min(hi, Math.max(lo, from + ms)));
  }

  /** Plays from the cursor; stops at the end (live: rejoins the live feed). */
  function play() {
    const lo = first();
    const hi = last();
    if (lo === null || hi === null) return;
    if (live.value || cursor.value === null || cursor.value >= hi) seek(lo);
    stopPlay();
    playing.value = true;
    player = setInterval(() => {
      const end = last() ?? 0;
      const next = (cursor.value ?? end) + PLAY_TICK_MS * speed.value;
      if (next >= end) {
        stopPlay();
        if (options.isReplay()) cursor.value = end;
        else follow();
        return;
      }
      cursor.value = next;
    }, PLAY_TICK_MS);
  }

  function stopPlay() {
    if (player) clearInterval(player);
    player = undefined;
    playing.value = false;
  }

  const togglePlay = () => (playing.value ? stopPlay() : play());

  store.onReset(() => follow());
  if (getCurrentScope()) onScopeDispose(stopPlay);

  return { live, cursor, playing, speed, seek, follow, hold, step, play, stopPlay, togglePlay };
}

export type Playback = ReturnType<typeof usePlayback>;
