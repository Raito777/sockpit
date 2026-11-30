/**
 * État de la page : enregistrement, direct ou pause, curseur de la frise, filtres, sélection.
 * Une seule source de vérité : la frise pilote le curseur, la console et le détail le suivent.
 *
 * Étape 4 : alimenté par le faux jeu (générateur). Plus tard : par le WebSocket du collecteur,
 * en appelant `ingest()` à chaque lot reçu.
 */

import { computed, markRaw, reactive, ref, shallowRef, watch } from "vue";
import type { Batch, ObsEvent } from "@sockpit/protocol";
import { FakeGame, type Scenario } from "../data/generator.js";
import { Recording, indexAt } from "../data/recording.js";
import { emptyFilter, matches } from "../data/filter.js";
import { KINDS } from "../data/describe.js";

export function useSockpit(options: { maxEvents?: number } = {}) {
  const recording = shallowRef(markRaw(new Recording(options.maxEvents)));
  /** incrémenté à chaque lot : les vues relisent l'enregistrement */
  const version = ref(0);
  /** en direct, le curseur suit le dernier événement ; en pause, il reste où on l'a mis */
  const live = ref(true);
  /** heure du curseur (ms) ; null = fin de l'enregistrement */
  const cursor = ref<number | null>(null);
  const selected = shallowRef<ObsEvent | null>(null);
  const filter = reactive(emptyFilter(KINDS));
  /** événements qui passent le filtre, tenus à jour lot par lot */
  const filtered = shallowRef<ObsEvent[]>(markRaw([]));

  const refilter = () => {
    filtered.value = markRaw(recording.value.events.filter((e) => matches(e, filter)));
  };
  watch(() => [filter.client, filter.group, filter.name, [...filter.kinds].join()], refilter);

  function ingest(batch: Batch) {
    const before = recording.value.evicted;
    const added = recording.value.ingest(batch);
    if (recording.value.evicted !== before || (added.length && filtered.value.length && added[0].t < filtered.value[filtered.value.length - 1].t)) {
      refilter();
    } else {
      for (const e of added) if (matches(e, filter)) filtered.value.push(e);
    }
    version.value++;
  }

  /** Indice, dans la liste filtrée, de l'événement au curseur (dernier en direct). */
  const cursorIndex = computed(() => {
    void version.value;
    const list = filtered.value;
    if (live.value || cursor.value === null) return list.length - 1;
    const i = Math.min(list.length - 1, Math.max(0, indexAt(list, cursor.value)));
    // Message sélectionné : c'est lui, pas le premier de la même milliseconde.
    const sel = selected.value;
    if (sel && sel.t === cursor.value) for (let j = i; j < list.length && list[j].t === sel.t; j++) if (list[j] === sel) return j;
    return i;
  });

  function seek(t: number) {
    live.value = false;
    cursor.value = t;
  }

  function select(e: ObsEvent | null) {
    selected.value = e;
    if (e) seek(e.t);
  }

  function goLive() {
    live.value = true;
    cursor.value = null;
  }

  function pause() {
    if (!live.value) return;
    const events = recording.value.events;
    seek(events.length ? events[events.length - 1].t : Date.now());
  }

  /* ----- Faux jeu ----- */

  let game: FakeGame | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const scenario = shallowRef<Scenario | null>(null);

  function startFake(next: Scenario, tickMs = 100) {
    stopFake();
    recording.value = markRaw(new Recording(options.maxEvents));
    filtered.value = markRaw([]);
    selected.value = null;
    goLive();
    scenario.value = next;
    game = new FakeGame(next);
    const g = game;
    timer = setInterval(() => ingest(g.next(Date.now())), tickMs);
  }

  function stopFake() {
    if (timer) clearInterval(timer);
    timer = undefined;
    game = undefined;
  }

  function triggerFake(reason = "bouton de la page") {
    game?.trigger(reason);
  }

  return { recording, version, live, cursor, cursorIndex, selected, filter, filtered, scenario, ingest, seek, select, goLive, pause, startFake, stopFake, triggerFake };
}

export type Sockpit = ReturnType<typeof useSockpit>;
