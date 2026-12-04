<script setup lang="ts">
/**
 * Right column: the selected message. What caused it, what it is, whether it was written to the
 * network in time (the chain that sets Sockpit apart), then where it went. Empty: how to use it.
 */
import { computed } from "vue";
import type { ObsEvent } from "@sockpit/protocol";
import { useSockpitContext } from "../../composables/useSockpit.js";
import { clock, eventName, short } from "../../data/describe.js";
import { KIND_COLOR, KIND_NAMES } from "../../data/kinds.js";
import AskAi from "./AskAi.vue";
import { heading, kindLine, lastReceivedBefore, lastReceivedNote, slowWrites, thisMessage, writeSummary } from "./describe.js";

const s = useSockpitContext();

const e = computed(() => s.selected.value);
const cause = computed(() => (void s.version.value, e.value ? s.recording.value.cause(e.value) : undefined));
const effects = computed(() => (void s.version.value, e.value ? s.recording.value.effects(e.value) : []));
const writes = computed(() => (void s.version.value, e.value ? slowWrites(s.recording.value, e.value) : []));
const write = computed(() => writeSummary(writes.value));
const self = computed(() => (e.value ? thisMessage(e.value) : null));
const sends = computed(() => e.value?.k === "out" || e.value?.k === "bcast");
/** a trigger: the last message received before it */
const before = computed(() => (void s.version.value, e.value ? lastReceivedBefore(s.recording.value, e.value) : undefined));
const causeId = computed(() => (e.value && "cause" in e.value ? e.value.cause : undefined));

const fields = computed<[string, string][]>(() => {
  const x = e.value;
  if (!x) return [];
  const rows: [string, string][] = [];
  if ("ns" in x) rows.push(["Namespace", x.ns]);
  switch (x.k) {
    case "in":
      rows.push(["Sender", x.sid]);
      if (x.id !== undefined) rows.push(["Message no.", String(x.id)]);
      break;
    case "out":
      rows.push(["Recipient", x.sid]);
      break;
    case "bcast":
      rows.push(["Group", x.groups.length ? x.groups.map((g) => `${short(g)}`).join(", ") + ` (${x.n} players)` : `whole namespace (${x.n} players)`]);
      rows.push(["Sender", x.from === "server" ? "server" : x.from]);
      break;
    case "join":
    case "leave":
      rows.push(["Player", x.sid], ["Group", x.group]);
      break;
    case "connect":
      rows.push(["Player", x.sid], ["Name", x.label ?? "(not sent)"]);
      break;
    case "disconnect":
    case "wire":
      rows.push(["Player", x.sid]);
      break;
    case "trigger":
      rows.push(["Source", x.source]);
      break;
  }
  return rows;
});

const about = s.library.transport.about;
/** without a collector (online demo): the address of a default install */
const mcpUrl = computed(() => `${about || typeof location === "undefined" ? "localhost:4700" : location.host}/mcp`);
const summary = computed(() => {
  const id = s.library.current.value?.id;
  return id === undefined ? undefined : () => s.library.summary(id);
});
const route = (x: ObsEvent) => `${eventName(x) || KIND_NAMES[x.k]} · ${clock(x.t)}`;
</script>

<template>
  <div class="inspector">
    <p class="visually-hidden" role="status" aria-live="polite">{{ e ? `Selected: ${heading(e)}, ${clock(e.t)}` : "" }}</p>

    <template v-if="e">
      <div>
        <h2 class="h">{{ heading(e) }}</h2>
        <p class="kind"><span class="dot" :style="{ background: `var(${KIND_COLOR[e.k]})` }" />{{ kindLine(e) }}</p>
      </div>

      <ol class="chain" aria-label="Cause and effect">
        <li v-if="sends || e.k === 'join' || e.k === 'leave'">
          <span class="rail"><span class="node ring in" /><span class="bar" /></span>
          <button v-if="cause" type="button" class="step link" @click="s.select(cause)">
            <span class="cap">Caused by</span>
            <span class="t">{{ eventName(cause) || "message" }} received from {{ short("sid" in cause ? cause.sid : "") }}</span>
            <span class="mono">{{ clock(cause.t) }}<template v-if="'bytes' in cause"> · {{ cause.bytes }} B</template></span>
          </button>
          <div v-else class="step">
            <span class="cap">Caused by</span>
            <span class="t muted">{{ causeId !== undefined ? `Message no. ${causeId}, outside this recording` : "Nothing recorded" }}</span>
            <span class="note">{{ causeId !== undefined ? "" : "A game loop, a timer, or the cause → effect link was cut to save CPU." }}</span>
          </div>
        </li>
        <li v-if="e.k === 'trigger'">
          <span class="rail"><span class="node ring in" /><span class="bar" /></span>
          <button v-if="before" type="button" class="step link" @click="s.select(before.message)">
            <span class="cap">Last message received before</span>
            <span class="t">{{ eventName(before.message) || "message" }} from {{ short(before.message.sid) }}</span>
            <span class="mono">{{ clock(before.message.t) }} · {{ lastReceivedNote(before) }}</span>
            <span class="note">Sockpit doesn't see payloads or stacks: look at this message's handler first.</span>
          </button>
          <div v-else class="step">
            <span class="cap">Last message received before</span>
            <span class="t muted">None in the 30 seconds before</span>
          </div>
        </li>
        <li>
          <span class="rail"><span class="node fill" :style="{ background: `var(${KIND_COLOR[e.k]})` }" /><span v-if="sends || effects.length" class="bar" /></span>
          <div class="step">
            <span class="cap">This message</span>
            <span class="t">{{ self!.title }}</span>
            <span v-if="self!.detail" class="note">{{ self!.detail }}</span>
          </div>
        </li>
        <li v-if="sends">
          <span class="rail"><span class="node ring wire" /></span>
          <button v-if="writes.length" type="button" class="step link" @click="s.select(writes.reduce((a, b) => (b.waitMs > a.waitMs ? b : a)))">
            <span class="cap">Written to the network</span>
            <span class="t" :class="{ slow: write.slow }">{{ write.title }}</span>
            <span class="mono">{{ write.detail }}</span>
          </button>
          <div v-else class="step">
            <span class="cap">Written to the network</span>
            <span class="t">{{ write.title }}</span>
            <span class="note">{{ write.detail }}</span>
          </div>
        </li>
        <li v-if="e.k === 'in'">
          <span class="rail"><span class="node ring out" /></span>
          <div class="step">
            <span class="cap">Effects</span>
            <span v-if="!effects.length" class="t muted">No send caused by this message</span>
            <ul v-else class="effects">
              <li v-for="(x, i) in effects.slice(0, 20)" :key="i">
                <button type="button" class="link small" @click="s.select(x)">{{ KIND_NAMES[x.k] }} · {{ route(x) }}</button>
              </li>
              <li v-if="effects.length > 20" class="note">and {{ effects.length - 20 }} more</li>
            </ul>
          </div>
        </li>
      </ol>

      <dl class="fields">
        <template v-for="[k, v] in fields" :key="k">
          <dt>{{ k }}</dt>
          <dd>{{ v }}</dd>
        </template>
      </dl>
    </template>

    <div v-else class="empty">
      <h2 class="h">Nothing selected</h2>
      <p>Click a row or a moment on the timeline. You will see what caused the message, who received it, and whether it was written to the network.</p>
    </div>

    <AskAi
      class="ask"
      :url="mcpUrl"
      :enabled="s.connection.mcp.value?.enabled ?? true"
      :token="s.connection.mcp.value?.token ?? false"
      :recording="s.screen.value === 'replay'"
      :install-url="about?.installUrl"
      :summary="summary"
    />
  </div>
</template>

<style scoped>
.inspector {
  display: flex;
  flex-direction: column;
  gap: var(--space-10);
  min-height: 100%;
  padding: 18px 18px var(--space-8);
}
.h {
  font-size: var(--text-xl);
  font-weight: var(--weight-semibold);
  line-height: 1.25;
  overflow-wrap: anywhere;
}
.kind {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-top: var(--space-2);
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.chain {
  display: flex;
  flex-direction: column;
  padding: 0;
  list-style: none;
}
.chain > li {
  display: flex;
  gap: var(--space-6);
}
.rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 14px;
}
.node {
  flex: none;
  border-radius: 50%;
}
.node.ring {
  width: 10px;
  height: 10px;
  margin-top: 5px;
}
.node.in {
  box-shadow: 0 0 0 2px var(--kind-in);
}
.node.out {
  box-shadow: 0 0 0 2px var(--kind-out);
}
.node.wire {
  box-shadow: 0 0 0 2px var(--kind-wire);
}
.node.fill {
  width: 14px;
  height: 14px;
  margin-top: 3px;
}
.bar {
  flex: 1;
  width: 2px;
  background: var(--color-rail);
}
.step {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  min-width: 0;
  padding: 0 0 var(--space-8);
  border: 0;
  background: none;
  color: var(--color-text);
  text-align: left;
}
.step.link:hover .t {
  text-decoration: underline;
}
.cap {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.t {
  font-weight: var(--weight-semibold);
  overflow-wrap: anywhere;
}
.t.slow {
  color: var(--kind-wire);
}
.t.muted {
  font-weight: var(--weight-regular);
  color: var(--color-text-secondary);
}
.mono {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.note {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.effects {
  padding: 0;
  list-style: none;
}
.link.small {
  padding: var(--space-1) 0;
  border: 0;
  background: none;
  color: var(--color-link);
  font-size: var(--text-md);
  text-align: left;
}
.fields {
  display: grid;
  grid-template-columns: 96px 1fr;
  gap: var(--space-3) var(--space-5);
  padding-top: var(--space-8);
  border-top: 1px solid var(--color-border);
  font-size: var(--text-md);
}
dt {
  color: var(--color-text-muted);
}
dd {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.empty p {
  margin-top: var(--space-3);
  font-size: var(--text-md);
  line-height: var(--leading-relaxed);
  color: var(--color-text-muted);
}
.ask {
  margin-top: auto;
}
</style>
