/**
 * État de la page : enregistrement, direct ou pause, curseur de la frise, filtres, sélection.
 * Une seule source de vérité : la frise pilote le curseur, la console et le détail le suivent.
 *
 * Deux sources : le collecteur (WebSocket `/live`, quand la page est servie par lui ou que Vite
 * le relaie) ou le faux jeu (générateur), sinon.
 */

import { computed, markRaw, reactive, ref, shallowRef, watch } from "vue";
import type { Batch, ObsEvent } from "@sockpit/protocol";
import { FakeGame, type Scenario } from "../data/generator.js";
import { Recording, indexAt } from "../data/recording.js";
import { emptyFilter, matches } from "../data/filter.js";
import { KINDS } from "../data/describe.js";
import type { LiveMessage } from "../data/live.js";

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
  /** heure du dernier lot reçu de chaque agent : à la reconnexion, l'historique déjà vu est ignoré */
  const lastBatchT = new Map<string, number>();

  const refilter = () => {
    filtered.value = markRaw(recording.value.events.filter((e) => matches(e, filter)));
  };
  watch(() => [filter.client, filter.group, filter.name, [...filter.kinds].join()], refilter);

  function ingest(batch: Batch) {
    lastBatchT.set(batch.agent.id, Math.max(batch.t, lastBatchT.get(batch.agent.id) ?? -Infinity));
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

  /* ----- Collecteur ----- */

  /**
   * "fake" : faux jeu ; "live" : collecteur ; "offline" : collecteur perdu, reconnexion en cours ;
   * "idle" : onglet caché depuis longtemps, direct débranché (le module revient en veille).
   */
  const source = ref<"fake" | "live" | "offline" | "idle">("fake");
  /** lots que le collecteur n'a pas pu envoyer à cette page (page trop lente) */
  const skipped = ref(0);
  let ws: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let liveUrl = "";

  function reset() {
    recording.value = markRaw(new Recording(options.maxEvents));
    filtered.value = markRaw([]);
    selected.value = null;
    goLive();
  }

  /**
   * Se branche sur le collecteur (`ws://hôte/live`) ; se reconnecte seul s'il redémarre.
   * `keep` : garder ce qui est déjà affiché (reconnexion) et n'ajouter que les lots nouveaux.
   */
  function connectLive(url: string, keep = false) {
    stopFake();
    disconnectLive();
    liveUrl = url;
    if (!keep) {
      reset();
      lastBatchT.clear();
    }
    source.value = "offline";
    const socket = (ws = new WebSocket(url));
    socket.onopen = () => { source.value = "live"; };
    socket.onmessage = (m) => {
      let msg: LiveMessage;
      try {
        msg = JSON.parse(String(m.data)) as LiveMessage;
      } catch {
        return;
      }
      if (msg.type === "hello") {
        for (const b of msg.history) if (b.t > (lastBatchT.get(b.agent.id) ?? -Infinity)) ingest(b);
      } else if (msg.type === "batches") {
        for (const b of msg.batches) ingest(b);
      } else if (msg.type === "lag") {
        skipped.value += msg.skipped;
      }
    };
    socket.onclose = () => {
      if (ws !== socket) return;
      source.value = "offline";
      retry = setTimeout(() => connectLive(liveUrl, true), 2_000);
    };
  }

  /* ----- Onglet caché ----- */

  // Tant qu'une page est branchée, le module envoie le détail (coûteux). Un onglet oublié en
  // arrière-plan rend la veille au module au bout de `idleAfterMs`, et se rebranche au retour.
  let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  function setHidden(hidden: boolean, idleAfterMs = 120_000) {
    if (hiddenTimer) clearTimeout(hiddenTimer);
    hiddenTimer = undefined;
    if (hidden && (source.value === "live" || source.value === "offline")) {
      hiddenTimer = setTimeout(() => {
        disconnectLive();
        source.value = "idle";
      }, idleAfterMs);
    } else if (!hidden && source.value === "idle") {
      connectLive(liveUrl, true);
    }
  }

  function disconnectLive() {
    if (retry) clearTimeout(retry);
    retry = undefined;
    const socket = ws;
    ws = undefined;
    socket?.close();
  }

  /** Bouton « déclencher » : le collecteur le transmet au module, le faux jeu le simule. */
  async function trigger(reason = "bouton de la page") {
    if (source.value === "fake") return triggerFake(reason);
    await fetch(`/api/trigger?reason=${encodeURIComponent(reason)}`, { method: "POST" }).catch(() => undefined);
  }

  /* ----- Faux jeu ----- */

  let game: FakeGame | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const scenario = shallowRef<Scenario | null>(null);

  function startFake(next: Scenario, tickMs = 100) {
    stopFake();
    disconnectLive();
    source.value = "fake";
    reset();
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

  return {
    recording, version, live, cursor, cursorIndex, selected, filter, filtered, scenario, source, skipped,
    ingest, seek, select, goLive, pause, startFake, stopFake, triggerFake, connectLive, disconnectLive, trigger, setHidden,
  };
}

export type Sockpit = ReturnType<typeof useSockpit>;
