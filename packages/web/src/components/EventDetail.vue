<script setup lang="ts">
/** Event detail: sender, groups, recipients, cause, effects, delayed write. */
import { computed } from "vue";
import type { ObsEvent } from "@sockpit/protocol";
import type { Recording } from "../data/recording.js";
import { KIND_LABELS, clock, eventName, route } from "../data/describe.js";

const props = defineProps<{ event: ObsEvent | null; recording: Recording; version: number }>();
const emit = defineEmits<{ select: [e: ObsEvent] }>();

const fields = computed(() => {
  const e = props.event;
  if (!e) return [];
  const rows: [string, string][] = [["time", clock(e.t)], ["kind", KIND_LABELS[e.k]]];
  const name = eventName(e);
  if (name) rows.push(["name", name]);
  if ("ns" in e) rows.push(["space", e.ns]);
  switch (e.k) {
    case "in":
      rows.push(["sender", e.sid], ["size", `${e.bytes} bytes (estimated)`]);
      if (e.id !== undefined) rows.push(["message no.", String(e.id)]);
      break;
    case "out":
      rows.push(["sender", "server"], ["recipient", e.sid], ["size", `${e.bytes} bytes (estimated)`]);
      break;
    case "bcast":
      rows.push(
        ["sender", e.from === "server" ? "server" : e.from],
        ["groups", e.groups.length ? e.groups.join(", ") : "whole space"],
        ["excluded", e.except.join(", ") || "none"],
        ["recipients", String(e.n)],
        ["size", `${e.bytes} bytes (estimated) × ${e.n}`],
      );
      break;
    case "join":
    case "leave":
      rows.push(["client", e.sid], ["group", e.group]);
      break;
    case "connect":
      rows.push(["client", e.sid], ["readable name", e.label ?? "(not sent)"]);
      break;
    case "disconnect":
      rows.push(["client", e.sid], ["reason", e.reason], ["never written", String(e.unsent ?? 0)]);
      break;
    case "wire":
      rows.push(["client", e.sid], ["packets", String(e.packets)], ["wait", `${e.waitMs} ms`]);
      break;
    case "trigger":
      rows.push(["source", e.source], ["reason", e.reason]);
      // Repeats grouped by the module: this event stands for several identical triggers.
      if (e.count && e.count > 1) rows.push(["occurrences", `${e.count} (identical repeats, grouped)`]);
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
  // Direct send: the recipient. Broadcast: we can't tell who waited without per-client detail.
  return e.k === "out" ? props.recording.wireAfter(e.sid, e.t) : [];
});
</script>

<template>
  <aside class="detail" aria-label="Message detail">
    <p v-if="!event" class="hint">Click a message in the console to see its detail.</p>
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
        <p v-else-if="event.cause !== undefined" class="hint">Message no. {{ event.cause }} is outside the recording.</p>
        <p v-else class="hint">None (game loop, timer, or cause → effect link cut).</p>
      </section>
      <section v-if="event.k === 'in'">
        <h3>Effects ({{ effects.length }})</h3>
        <ul>
          <li v-for="(x, i) in effects" :key="i">
            <button class="link" @click="emit('select', x)">{{ KIND_LABELS[x.k] }} · {{ eventName(x) }} · {{ route(x) }}</button>
          </li>
        </ul>
        <p v-if="!effects.length" class="hint">This message caused no send.</p>
      </section>
      <section v-if="event.k === 'out'">
        <h3>Network write</h3>
        <p v-if="!delays.length" class="hint">Written immediately (no wait reported within a second).</p>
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
