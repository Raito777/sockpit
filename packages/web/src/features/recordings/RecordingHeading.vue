<script setup lang="ts">
/**
 * Header of a replayed recording: its title (the error), what made it, its size, its repeats;
 * Export (for an AI, or a text summary) and "⋯" (rename, keep, delete).
 */
import { computed } from "vue";
import { useSockpitContext } from "../../composables/useSockpit.js";
import { SpBadge, SpIcon, SpMenu, SpMenuItem, SpStatus, useClipboard } from "../../ui/index.js";
import AppHeader from "../shell/AppHeader.vue";
import { useRecordingActions } from "./actions.js";
import { capturedBy, dayTimeSec, num, recordingTitle, repeats, spanText, duration } from "./format.js";

const s = useSockpitContext();
const actions = useRecordingActions();
const { state: copyState, copy } = useClipboard(2_500);
const about = s.library.transport.about;

const session = computed(() => s.library.current.value);
const rep = computed(() => (session.value ? repeats(session.value) : null));
const subtitle = computed(() => {
  const x = session.value;
  if (!x) return "";
  void s.version.value;
  const counters = s.recording.value.lastCounters;
  const players = x.players ?? counters?.players;
  const groups = x.groups ?? counters?.groups;
  return [
    dayTimeSec(x.startedAt),
    capturedBy(x),
    spanText(duration(x)),
    players !== undefined ? `${num(players)} players` : "",
    groups !== undefined ? `${num(groups)} groups` : "",
    `${num(x.events)} messages`,
  ]
    .filter(Boolean)
    .join(" · ");
});

function copySummary() {
  const x = session.value;
  if (x) void copy(() => s.library.summary(x.id));
}
const copyNotice = computed(() => (copyState.value === "copied" ? "Summary copied" : copyState.value === "failed" ? "Copy failed" : ""));
</script>

<template>
  <AppHeader>
    <template v-if="session">
      <h1 class="h1">{{ recordingTitle(session) }}</h1>
      <p class="sub">{{ subtitle }}</p>
      <p v-if="rep" class="rep">
        <SpBadge tone="repeat" mono :label="rep.label">{{ rep.count }}</SpBadge>
        <span>Same error {{ rep.until }} · only this first one was recorded, the {{ num(session.occurrences! - 1) }} others were counted</span>
      </p>
    </template>
    <template #status>
      <SpStatus v-if="s.connection.agents.value.length" tone="neutral">Agent idle while you replay</SpStatus>
      <span class="visually-hidden" role="status">{{ copyNotice }}</span>
    </template>
    <template v-if="session" #actions>
      <SpMenu label="Export this recording" :width="330">
        <template #trigger>Export<SpIcon name="chevron-down" :size="12" /></template>
        <SpMenuItem
          v-if="s.library.exportUrl(session.id)"
          :href="s.library.exportUrl(session.id)!"
          download
          description="A file with every message and its cause, to give to an AI."
          @select="actions.exported"
        >
          Export for AI
        </SpMenuItem>
        <SpMenuItem
          v-else-if="about"
          :href="about.installUrl"
          target="_blank"
          rel="noopener"
          description="Exports are made by the collector: not available in this demo."
        >
          Install Sockpit to export recordings
        </SpMenuItem>
        <SpMenuItem description="A few lines about this recording, to paste in a ticket." @select="copySummary">
          {{ copyNotice || "Copy a text summary" }}
        </SpMenuItem>
      </SpMenu>
      <SpMenu label="More actions for this recording: rename, keep, delete" icon-only :width="220">
        <template #trigger><SpIcon name="more" /></template>
        <SpMenuItem @select="actions.askRename(session)">Rename…</SpMenuItem>
        <SpMenuItem @select="actions.keep(session, !session.kept)">{{ session.kept ? "Don't keep" : "Keep" }}</SpMenuItem>
        <SpMenuItem tone="danger" @select="actions.askDelete(session)">Delete…</SpMenuItem>
      </SpMenu>
    </template>
  </AppHeader>
</template>

<style scoped>
.h1 {
  font-size: var(--text-2xl);
  font-weight: var(--weight-semibold);
  line-height: var(--leading-tight);
  overflow-wrap: anywhere;
}
.sub {
  margin-top: var(--space-1);
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
.rep {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-4);
  margin-top: var(--space-2);
  font-size: var(--text-md);
  color: var(--color-text-secondary);
}
</style>
