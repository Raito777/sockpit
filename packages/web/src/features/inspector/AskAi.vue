<script setup lang="ts">
/**
 * Pointer for an AI agent: the collector's MCP address to give it. When MCP is off, says how to
 * turn it on (decision Q16). Without a collector (online demo, `installUrl`): the address an
 * install would have, and the recording's summary to copy.
 */
import { computed } from "vue";
import { SpButton, SpCopyField, useClipboard } from "../../ui/index.js";

const { url, enabled = true, token = false, recording = true, installUrl, summary } = defineProps<{
  /** MCP address, e.g. localhost:4700/mcp */
  url: string;
  /** false: the collector has MCP turned off */
  enabled?: boolean;
  /** the MCP server needs a token (SOCKPIT_MCP_TOKEN) */
  token?: boolean;
  /** a recording is open (otherwise: about the live traffic) */
  recording?: boolean;
  /** no collector here: where to install Sockpit */
  installUrl?: string;
  /** the open recording's text summary (Markdown), for "Copy the summary" */
  summary?: () => Promise<string>;
}>();

const { state, copy } = useClipboard(2_500);
const copyLabel = computed(() => (state.value === "copied" ? "Summary copied" : state.value === "failed" ? "Copy failed" : "Copy the summary"));
</script>

<template>
  <section class="ask" aria-labelledby="ask-ai-title">
    <h2 id="ask-ai-title">Ask an AI about this {{ recording ? "recording" : "traffic" }}</h2>
    <template v-if="installUrl">
      <p>
        In <a :href="installUrl" target="_blank" rel="noopener">your install</a>, point your agent at the collector's MCP address, then ask
        about {{ recording ? "this recording" : "what is happening" }}.
      </p>
      <SpCopyField :value="url" label="Copy the MCP address" />
      <template v-if="recording && summary">
        <p>Or paste this recording's summary into a conversation:</p>
        <SpButton size="sm" @click="copy(summary)">{{ copyLabel }}</SpButton>
        <span class="visually-hidden" role="status">{{ state === "idle" ? "" : copyLabel }}</span>
      </template>
    </template>
    <template v-else-if="enabled">
      <p>Point your agent at the collector, then ask about {{ recording ? "this recording" : "what is happening" }}.</p>
      <SpCopyField :value="url" label="Copy the MCP address" />
      <p v-if="token" class="small">Give it the token set with <code>SOCKPIT_MCP_TOKEN</code> (Authorization: Bearer …).</p>
    </template>
    <p v-else>MCP is off: set <code>SOCKPIT_MCP_TOKEN</code> on the collector to let an agent read the recordings.</p>
  </section>
</template>

<style scoped>
.ask {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding-top: var(--space-8);
  border-top: 1px solid var(--color-border);
  font-size: var(--text-md);
  line-height: var(--leading-relaxed);
  color: var(--color-text-muted);
}
h2 {
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
  color: var(--color-text);
}
code {
  color: var(--color-text);
}
a {
  color: var(--color-text-secondary);
}
.ask :deep(.sp-button) {
  align-self: flex-start;
}
.small {
  font-size: var(--text-sm);
}
</style>
