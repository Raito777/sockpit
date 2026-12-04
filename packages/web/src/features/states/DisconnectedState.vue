<script setup lang="ts">
/**
 * No game server any more, but recordings to look at. If the game left right after an error,
 * the recording it captured is the first thing to open.
 */
import { computed } from "vue";
import { useSockpitContext } from "../../composables/useSockpit.js";
import { SpButton, SpCopyField } from "../../ui/index.js";
import { useRecordingActions } from "../recordings/actions.js";
import { hms, recordingTitle, spanText } from "../recordings/format.js";
import { INSTALL, powershellCommand, unixCommand } from "./commands.js";

const s = useSockpitContext();
const actions = useRecordingActions();

/** When the last agent was last heard from (page clock). */
const goneAt = computed(() => {
  const seen = s.connection.agents.value.map((a) => a.lastSeen).filter((t) => t > 0);
  return seen.length ? Math.max(...seen) : null;
});
/** The recording made by a trigger shortly before the game left. */
const captured = computed(() => {
  const at = goneAt.value;
  const list = s.library.sessions.value.filter((x) => x.kind === "trigger" && x.endedAt !== null).sort((a, b) => b.startedAt - a.startedAt);
  const newest = list[0];
  if (!newest || !at) return null;
  return at - (newest.firstTriggerAt ?? newest.startedAt) < 120_000 ? newest : null;
});
const isWindows = typeof navigator !== "undefined" && /win/i.test(navigator.platform ?? "");
</script>

<template>
  <section class="what" aria-labelledby="gone-title">
    <h1 id="gone-title">{{ goneAt ? `The game server disconnected at ${hms(goneAt)}` : "No game server is connected" }}</h1>
    <template v-if="captured">
      <p class="lead">
        Its last batch arrived {{ spanText(Math.max(0, goneAt! - (captured.firstTriggerAt ?? captured.startedAt))) }} after an error:
        <code>{{ recordingTitle(captured) }}</code>. Sockpit saved it with the seconds before it.
      </p>
      <div class="actions">
        <SpButton variant="solid" size="lg" @click="s.openSession(captured.id)">Open the recording it captured</SpButton>
        <SpButton v-if="s.library.exportUrl(captured.id)" size="lg" :href="s.library.exportUrl(captured.id)!" download @click="actions.exported">Export for AI</SpButton>
      </div>
      <p class="note">Exporting keeps the recording: it will not be replaced by newer ones.</p>
    </template>
    <p v-else class="lead">Open a recording on the left to replay it. Recordings stay in the collector until they are replaced or deleted.</p>
  </section>

  <section class="back" aria-labelledby="back-title">
    <h2 id="back-title">When the game is back</h2>
    <p class="lead">Restart it with the same variables. This page switches to Live on its own as soon as the agent reports in.</p>
    <p class="os">{{ isWindows ? "PowerShell" : "Linux and macOS" }}</p>
    <SpCopyField block :value="isWindows ? powershellCommand() : unixCommand()" label="Copy the start command" />
    <p class="note">Not installed yet? <code>{{ INSTALL }}</code> in the game's folder first. If the collector has a token, add <code>SOCKPIT_TOKEN</code>.</p>
  </section>
</template>

<style scoped>
.what,
.back {
  padding: var(--space-12);
  border-radius: var(--radius-xl);
  background: var(--color-surface);
  box-shadow: var(--shadow-panel);
}
h1 {
  font-size: 22px;
  font-weight: var(--weight-semibold);
}
h2 {
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
}
.lead {
  margin-top: var(--space-4);
  line-height: var(--leading-relaxed);
  color: var(--color-text-secondary);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-5);
  margin-top: var(--space-10);
}
.note {
  margin-top: var(--space-6);
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
.os {
  margin: var(--space-8) 0 var(--space-3);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-text-muted);
}
code {
  color: var(--color-text);
}
</style>
