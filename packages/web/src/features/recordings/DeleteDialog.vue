<script setup lang="ts">
/**
 * Confirmation before deleting a recording: what goes, that it can't come back, and a way to
 * export it first. Cancel has the focus (the safe choice).
 */
import type { SessionInfo } from "../../data/live.js";
import { formatBytes } from "../../data/describe.js";
import { SpButton, SpDialog } from "../../ui/index.js";
import { clockDuration, dayTime, duration, num, recordingTitle } from "./format.js";

const open = defineModel<boolean>("open", { required: true });
const { session, exportUrl } = defineProps<{ session: SessionInfo | null; /** null: no export here */ exportUrl: string | null }>();
const emit = defineEmits<{ confirm: [id: number]; exported: [] }>();

function confirm() {
  if (session) emit("confirm", session.id);
  open.value = false;
}
</script>

<template>
  <SpDialog v-model:open="open" title="Delete this recording?" tone="danger">
    <template v-if="session">
      <p class="what">{{ recordingTitle(session) }}</p>
      <p class="meta">
        {{ dayTime(session.startedAt) }} · {{ clockDuration(duration(session)) }} · {{ num(session.events) }} messages<template v-if="session.bytes !== undefined"> · {{ formatBytes(session.bytes) }}</template>
      </p>
      <p class="warn">
        It is removed from the collector for good, and Sockpit can't bring it back.<template v-if="exportUrl"> If you might need it, export it first.</template>
      </p>
    </template>
    <template #actions>
      <SpButton v-if="exportUrl" variant="link" :href="exportUrl" download class="first" @click="emit('exported')">Export for AI first</SpButton>
      <!-- eslint-disable-next-line vuejs-accessibility/no-autofocus -- the safe choice of a destructive dialog -->
      <SpButton autofocus @click="open = false">Cancel</SpButton>
      <SpButton variant="solid" tone="danger" @click="confirm">Delete recording</SpButton>
    </template>
  </SpDialog>
</template>

<style scoped>
.what {
  font-weight: var(--weight-semibold);
  color: var(--color-text);
  overflow-wrap: anywhere;
}
.meta {
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
.warn {
  margin-top: var(--space-6);
}
.first {
  margin-right: auto;
}
</style>
