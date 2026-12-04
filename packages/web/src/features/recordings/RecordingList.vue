<script setup lang="ts">
/**
 * Left column: the recordings kept by the collector, newest first, with the one in progress on
 * top. Opening one replays it.
 */
import { computed } from "vue";
import { useSockpitContext } from "../../composables/useSockpit.js";
import { formatBytes } from "../../data/describe.js";
import { SpStatus, useNow } from "../../ui/index.js";
import RecordingCard from "./RecordingCard.vue";
import { useRecordingActions } from "./actions.js";
import { clockDuration, hms } from "./format.js";

const { max = 10 } = defineProps<{ /** recordings kept before the oldest is replaced */ max?: number }>();

const s = useSockpitContext();
const actions = useRecordingActions();
const now = useNow();

const inProgress = computed(() => s.library.recordingSession.value);
const done = computed(() => s.library.sessions.value.filter((x) => x.endedAt !== null).sort((a, b) => b.startedAt - a.startedAt));
const totalBytes = computed(() => s.library.sessions.value.reduce((n, x) => n + (x.bytes ?? 0), 0));
const countLabel = computed(() => `${done.value.length} of ${max}${totalBytes.value ? ` · ${formatBytes(totalBytes.value)}` : ""}`);
const LIMIT_MS = 10 * 60_000;
const about = s.library.transport.about;
</script>

<template>
  <nav class="recordings" aria-labelledby="recordings-title">
    <div class="head">
      <h2 id="recordings-title">Recordings</h2>
      <span class="count">{{ countLabel }}</span>
    </div>

    <div v-if="inProgress" class="progress">
      <SpStatus tone="recording" pulse>Recording in progress</SpStatus>
      <span class="meta">
        Manual · started {{ hms(inProgress.startedAt) }} · {{ clockDuration(now - inProgress.startedAt) }} of {{ clockDuration(LIMIT_MS) }}
      </span>
    </div>

    <ul v-if="done.length" class="list">
      <RecordingCard
        v-for="x in done"
        :key="x.id"
        :session="x"
        :current="s.library.current.value?.id === x.id"
        :fresh="s.library.fresh.value === x.id"
        :export-url="s.library.exportUrl(x.id)"
        :install-url="about?.installUrl"
        @open="s.openSession(x.id)"
        @keep="(k) => actions.keep(x, k)"
        @remove="actions.askDelete(x)"
        @exported="actions.exported"
      />
    </ul>
    <div v-else class="empty">
      <p class="empty-title">None yet</p>
      <p>A recording appears here by itself when the game raises an error, or when you freeze the last 5 minutes or press Record.</p>
    </div>

    <p v-if="about" class="note">{{ about.listNote }}</p>
    <p class="legend">
      Orange tick = trigger. ×N = the same error happened again: counted, not recorded again. Beyond {{ max }} recordings, the
      oldest one that isn't kept is replaced. Exporting or keeping a recording protects it.
    </p>
  </nav>
</template>

<style scoped>
.recordings {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-height: 0;
  padding: var(--space-7) var(--space-5);
  overflow-y: auto;
}
.head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  padding: 0 var(--space-4) var(--space-4);
}
h2 {
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
}
.count {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: 0;
}
.progress {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
  padding: 11px 12px;
  border-radius: var(--radius-lg);
  background: var(--color-error-bg);
  box-shadow: 0 0 0 1px var(--color-warning);
}
.meta {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.empty {
  padding: var(--space-4);
  font-size: var(--text-md);
  line-height: var(--leading-relaxed);
  color: var(--color-text-muted);
}
.empty-title {
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}
.note {
  margin-top: var(--space-4);
  padding: var(--space-4);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  font-size: var(--text-sm);
  line-height: var(--leading-relaxed);
  color: var(--color-text-secondary);
}
.legend {
  margin-top: auto;
  padding: var(--space-4);
  font-size: var(--text-sm);
  line-height: var(--leading-relaxed);
  color: var(--color-text-muted);
}
</style>
