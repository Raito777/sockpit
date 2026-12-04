<script setup lang="ts">
/**
 * One recording in the list: title, kind and date, repeats, activity curve with the trigger,
 * duration · messages · size. Its actions (export, keep, delete) are in a "⋯" menu: deleting is
 * never one click away from opening.
 */
import { computed } from "vue";
import type { SessionInfo } from "../../data/live.js";
import { SpBadge, SpIcon, SpMenu, SpMenuItem, SpSparkline } from "../../ui/index.js";
import { dayTime, recordingKind, recordingMeta, recordingTitle, repeats } from "./format.js";

const { session, current = false, fresh = false, exportUrl, installUrl } = defineProps<{
  session: SessionInfo;
  /** the recording being replayed */
  current?: boolean;
  /** just saved from this page */
  fresh?: boolean;
  /** null: no export here (online demo) */
  exportUrl: string | null;
  /** where to install Sockpit, when there is no export */
  installUrl?: string;
}>();
const emit = defineEmits<{ open: []; keep: [kept: boolean]; remove: []; exported: [] }>();

const title = computed(() => recordingTitle(session));
const kind = computed(() => recordingKind(session));
const rep = computed(() => repeats(session));
/** position of the first trigger on the curve, 0–1 */
const marker = computed(() => {
  const s = session;
  if (!s.firstTriggerAt || s.endedAt === null || s.endedAt <= s.startedAt) return null;
  return (s.firstTriggerAt - s.startedAt) / (s.endedAt - s.startedAt);
});
</script>

<template>
  <li class="card" :class="{ current, fresh }">
    <button type="button" class="open" :aria-current="current ? 'true' : undefined" @click="emit('open')">
      <span class="title">{{ title }}<SpBadge v-if="fresh" tone="new">New</SpBadge></span>
      <span class="line">
        <span class="kind" :class="{ triggered: session.kind === 'trigger' }">{{ kind }}</span>
        · {{ dayTime(session.startedAt) }}<template v-if="session.kept"> · Kept</template>
      </span>
      <span v-if="rep" class="repeat">
        <SpBadge tone="repeat" mono :label="rep.label">{{ rep.count }}</SpBadge>{{ rep.until }}
      </span>
      <SpSparkline
        v-if="session.profile?.length"
        :values="session.profile"
        :marker="marker"
        :color="current ? 'var(--kind-in)' : 'var(--color-text-faint)'"
      />
      <span class="meta">{{ recordingMeta(session) }}</span>
    </button>
    <div class="menu">
      <SpMenu :label="`More actions for ${title}`" icon-only variant="ghost" size="sm" align="end" :width="220">
        <template #trigger><SpIcon name="more" /></template>
        <SpMenuItem v-if="exportUrl" :href="exportUrl" download @select="emit('exported')">Export for AI</SpMenuItem>
        <SpMenuItem v-else-if="installUrl" :href="installUrl" target="_blank" rel="noopener">Install Sockpit to export recordings</SpMenuItem>
        <SpMenuItem @select="emit('keep', !session.kept)">{{ session.kept ? "Don't keep" : "Keep" }}</SpMenuItem>
        <SpMenuItem tone="danger" @select="emit('remove')">Delete…</SpMenuItem>
      </SpMenu>
    </div>
  </li>
</template>

<style scoped>
.card {
  position: relative;
  list-style: none;
}
.open {
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: 100%;
  padding: 11px 38px 11px 12px;
  border: 0;
  border-radius: var(--radius-lg);
  background: transparent;
  text-align: left;
}
.open:hover {
  background: var(--color-surface-raised);
}
.current .open {
  background: var(--color-surface-raised);
  box-shadow: 0 0 0 1px var(--color-border-strong);
}
.fresh .open {
  background: var(--color-success-bg);
  box-shadow: 0 0 0 1px var(--color-success-border);
}
.title {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  font-weight: var(--weight-semibold);
  line-height: 1.3;
  overflow-wrap: anywhere;
}
.line,
.meta {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.kind {
  font-weight: var(--weight-semibold);
  color: var(--color-text-secondary);
}
.kind.triggered {
  color: var(--color-error-text);
}
.repeat {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
}
.menu {
  position: absolute;
  top: 6px;
  right: 6px;
}
</style>
