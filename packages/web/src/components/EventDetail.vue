<script setup lang="ts">
/** Détail d'un événement : émetteur, groupes, destinataires, cause, effets, écriture retardée. */
import { computed } from "vue";
import type { ObsEvent } from "@sockpit/protocol";
import type { Recording } from "../data/recording.js";
import { KIND_LABELS, clock, eventName, route } from "../data/describe.js";

const props = defineProps<{ event: ObsEvent | null; recording: Recording; version: number }>();
const emit = defineEmits<{ select: [e: ObsEvent] }>();

const fields = computed(() => {
  const e = props.event;
  if (!e) return [];
  const rows: [string, string][] = [["heure", clock(e.t)], ["type", KIND_LABELS[e.k]]];
  const name = eventName(e);
  if (name) rows.push(["nom", name]);
  if ("ns" in e) rows.push(["espace", e.ns]);
  switch (e.k) {
    case "in":
      rows.push(["émetteur", e.sid], ["taille", `${e.bytes} octets (estimés)`]);
      if (e.id !== undefined) rows.push(["n° du message", String(e.id)]);
      break;
    case "out":
      rows.push(["émetteur", "serveur"], ["destinataire", e.sid], ["taille", `${e.bytes} octets (estimés)`]);
      break;
    case "bcast":
      rows.push(
        ["émetteur", e.from === "server" ? "serveur" : e.from],
        ["groupes", e.groups.length ? e.groups.join(", ") : "tout l'espace"],
        ["exclus", e.except.join(", ") || "aucun"],
        ["destinataires", String(e.n)],
        ["taille", `${e.bytes} octets (estimés) × ${e.n}`],
      );
      break;
    case "join":
    case "leave":
      rows.push(["client", e.sid], ["groupe", e.group]);
      break;
    case "connect":
      rows.push(["client", e.sid], ["nom lisible", e.label ?? "(non envoyé)"]);
      break;
    case "disconnect":
      rows.push(["client", e.sid], ["raison", e.reason], ["jamais écrits", String(e.unsent ?? 0)]);
      break;
    case "wire":
      rows.push(["client", e.sid], ["paquets", String(e.packets)], ["attente", `${e.waitMs} ms`]);
      break;
    case "trigger":
      rows.push(["source", e.source], ["raison", e.reason]);
      break;
  }
  return rows;
});

const cause = computed(() => (void props.version, props.event ? props.recording.cause(props.event) : undefined));
const effects = computed(() => (void props.version, props.event ? props.recording.effects(props.event).slice(0, 50) : []));
const delays = computed(() => {
  void props.version;
  const e = props.event;
  if (!e || (e.k !== "out" && e.k !== "bcast")) return [];
  // Envoi direct : le destinataire. Diffusion : on ne sait pas qui a attendu sans le détail par client.
  return e.k === "out" ? props.recording.wireAfter(e.sid, e.t) : [];
});
</script>

<template>
  <aside class="detail" aria-label="Détail du message">
    <p v-if="!event" class="hint">Cliquez sur un message de la console pour voir son détail.</p>
    <template v-else>
      <h2>{{ route(event) }}</h2>
      <dl>
        <template v-for="[k, v] in fields" :key="k">
          <dt>{{ k }}</dt>
          <dd>{{ v }}</dd>
        </template>
      </dl>
      <section v-if="event.k === 'out' || event.k === 'bcast' || event.k === 'join' || event.k === 'leave'">
        <h3>Cause</h3>
        <button v-if="cause" class="link" @click="emit('select', cause)">{{ clock(cause.t) }} · {{ eventName(cause) }} · {{ route(cause) }}</button>
        <p v-else-if="event.cause !== undefined" class="hint">Message n° {{ event.cause }} hors de l'enregistrement.</p>
        <p v-else class="hint">Aucune (boucle de jeu, minuteur, ou lien cause → effet coupé).</p>
      </section>
      <section v-if="event.k === 'in'">
        <h3>Effets ({{ effects.length }})</h3>
        <ul>
          <li v-for="(x, i) in effects" :key="i">
            <button class="link" @click="emit('select', x)">{{ KIND_LABELS[x.k] }} · {{ eventName(x) }} · {{ route(x) }}</button>
          </li>
        </ul>
        <p v-if="!effects.length" class="hint">Aucun envoi provoqué par ce message.</p>
      </section>
      <section v-if="event.k === 'out'">
        <h3>Écriture sur le réseau</h3>
        <p v-if="!delays.length" class="hint">Écrit aussitôt (aucune attente signalée dans la seconde).</p>
        <p v-for="(w, i) in delays" :key="i">{{ clock(w.t) }} · {{ route(w) }}</p>
      </section>
    </template>
  </aside>
</template>

<style scoped>
.detail { padding: 12px; border: 1px solid var(--line); border-radius: 6px; overflow: auto; min-height: 0; }
h2 { font-size: 15px; margin: 0 0 8px; word-break: break-all; }
h3 { font-size: 13px; margin: 14px 0 4px; color: var(--muted); }
dl { display: grid; grid-template-columns: 8.5em 1fr; gap: 2px 8px; margin: 0; font-size: 13px; }
dt { color: var(--muted); }
dd { margin: 0; word-break: break-all; }
ul { margin: 0; padding: 0; list-style: none; }
.link { background: none; border: 0; padding: 2px 0; color: var(--accent); cursor: pointer; text-align: left; font: inherit; font-size: 13px; }
.hint { color: var(--muted); font-size: 13px; }
</style>
