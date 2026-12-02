<script setup lang="ts">
/**
 * Catalogue of the design system (open the page with `?ui`): every component in its states.
 * Development aid and visual check; it uses only src/ui.
 */
import { ref } from "vue";
import {
  SpBadge,
  SpButton,
  SpChecklist,
  SpChip,
  SpCopyField,
  SpDialog,
  SpIcon,
  SpMenu,
  SpMenuItem,
  SpNotice,
  SpPanel,
  SpSearch,
  SpSegmented,
  SpSparkline,
  SpStatus,
  SpTextField,
  type IconName,
} from "../index.js";

const mode = ref<"live" | "replay">("replay");
const range = ref("30 s");
const speed = ref(1);
const chips = ref({ in: true, out: true, bcast: true, group: false, wire: true });
const query = ref("");
const password = ref("");
const dialog = ref(false);
const picked = ref("");

const SWATCHES = [
  "--color-bg", "--color-surface", "--color-surface-raised", "--color-border", "--color-border-strong", "--color-control",
  "--color-text", "--color-text-secondary", "--color-text-muted", "--color-link", "--color-live", "--color-error",
  "--color-repeat-bg", "--color-danger", "--kind-in", "--kind-out", "--kind-bcast", "--kind-group", "--kind-wire", "--kind-trigger",
];
const ICONS: IconName[] = ["more", "chevron-down", "search", "play", "pause", "back", "forward", "check", "close", "copy", "stop", "expand", "warning"];
const PS = '$env:SOCKPIT_URL = "http://127.0.0.1:4700/ingest"\nnpm start';
const SPARK = [0.2, 0.5, 0.5, 0.5, 0.55, 0.5, 0.5, 0.9, 0.6, 0.5, 0.5, 0.5, 0.5, 0.55, 0.5, 0.5, 0.5];
</script>

<template>
  <main class="catalog">
    <header>
      <h1>Sockpit design system</h1>
      <p>Components from <code>src/ui</code>, in their states. Tokens in <code>src/ui/tokens.css</code>.</p>
    </header>

    <SpPanel title="Colour roles">
      <ul class="swatches">
        <li v-for="s in SWATCHES" :key="s">
          <span class="swatch" :style="{ background: `var(${s})` }" />
          <code>{{ s }}</code>
        </li>
      </ul>
    </SpPanel>

    <SpPanel title="Typography">
      <p class="t-2xl">Error: score inconsistent</p>
      <p class="t-xl">state → 14 players in g-e4c7…</p>
      <p>Body text, Barlow 14 px. Numbers are tabular: 6,435 · 1,234</p>
      <p class="muted">Muted text, 13 px · Dec 1, 23:00:38</p>
      <p class="mono">Red Hat Mono · 23:00:38.921 · KNwWja… · 80 B</p>
    </SpPanel>

    <SpPanel title="Buttons">
      <div class="row">
        <SpButton variant="solid">Retry now</SpButton>
        <SpButton>Freeze the last 5 min</SpButton>
        <SpButton variant="outline" tone="warning"><span class="rec-dot" />Record, up to 10 min</SpButton>
        <SpButton variant="solid" tone="warning"><SpIcon name="stop" :size="12" />Stop recording</SpButton>
        <SpButton variant="solid" tone="danger">Delete recording</SpButton>
        <SpButton variant="ghost" tone="warning">Jump to the error</SpButton>
        <SpButton variant="ghost">Sign out</SpButton>
        <SpButton variant="link">Export for AI first</SpButton>
        <SpButton variant="soft" size="sm">Copy</SpButton>
        <SpButton disabled>Disabled</SpButton>
      </div>
      <div class="row">
        <SpButton icon-only label="Back 5 seconds"><SpIcon name="back" /></SpButton>
        <SpButton icon-only round variant="solid" size="lg" label="Play"><SpIcon name="play" /></SpButton>
        <SpButton icon-only label="Forward 5 seconds"><SpIcon name="forward" /></SpButton>
        <SpButton pressed><SpIcon name="pause" :size="14" />Hold the view</SpButton>
        <SpButton size="sm">Small</SpButton>
        <SpButton size="lg">Large</SpButton>
      </div>
    </SpPanel>

    <SpPanel title="Segmented controls and chips">
      <div class="row">
        <SpSegmented
          v-model="mode"
          label="Mode"
          :options="[{ value: 'live', label: 'Live', dot: 'var(--color-live)', tone: 'live' }, { value: 'replay', label: 'Replay' }]"
        />
        <SpSegmented v-model="range" label="Time range" size="sm" :options="[{ value: '30 s', label: '30 s' }, { value: '5 min', label: '5 min' }]" />
        <SpSegmented v-model="speed" label="Speed" mono :options="[{ value: 0.25, label: '×0.25' }, { value: 1, label: '×1' }, { value: 4, label: '×4' }]" />
      </div>
      <div class="row">
        <SpChip v-model:pressed="chips.in" label="Received" color="var(--kind-in)" count="3,260" />
        <SpChip v-model:pressed="chips.out" label="Sent" color="var(--kind-out)" count="104" />
        <SpChip v-model:pressed="chips.bcast" label="Broadcast" color="var(--kind-bcast)" count="3,001" />
        <SpChip v-model:pressed="chips.group" label="Join / leave" color="var(--kind-group)" count="58" />
        <SpChip v-model:pressed="chips.wire" label="Network delays" color="var(--kind-wire)" count="12" />
      </div>
    </SpPanel>

    <SpPanel title="Badges and status">
      <div class="row">
        <SpBadge tone="repeat" mono label="Same error 348 times">×348</SpBadge>
        <SpBadge tone="new">New</SpBadge>
        <SpBadge>Kept</SpBadge>
        <SpBadge tone="warning">Error</SpBadge>
        <SpStatus tone="live">Agent sending detail · 1.87 % of 3 %</SpStatus>
        <SpStatus tone="neutral">Agent idle · 0.51 % of 3 %</SpStatus>
        <SpStatus tone="recording" pulse>Recording 0:42 of 10:00</SpStatus>
        <SpStatus tone="error">Collector unreachable</SpStatus>
        <SpStatus tone="off">No game server connected</SpStatus>
      </div>
    </SpPanel>

    <SpPanel title="Fields">
      <div class="grid">
        <SpSearch v-model="query" label="Filter messages" placeholder="Player, group or event — try group:g-e4c7" />
        <SpTextField v-model="password" label="Password" type="password" autocomplete="current-password" />
        <SpTextField v-model="password" label="Password (error)" type="password" error="Wrong password. 3 tries left, then a 15-minute pause." />
        <SpCopyField value="localhost:4700/mcp" label="Copy the MCP address" />
        <SpCopyField block :value="PS" label="Copy the PowerShell commands" />
      </div>
    </SpPanel>

    <SpPanel title="Menu, dialog, notice">
      <div class="row">
        <SpMenu label="Export this recording" :width="330">
          <template #trigger>Export<SpIcon name="chevron-down" :size="12" /></template>
          <SpMenuItem description="A file with every message and its cause, to give to an AI." @select="picked = 'export'">Export for AI</SpMenuItem>
          <SpMenuItem description="Five lines about this error, to paste in a ticket." @select="picked = 'summary'">Copy a text summary</SpMenuItem>
        </SpMenu>
        <SpMenu label="More actions" icon-only align="start" :width="200">
          <template #trigger><SpIcon name="more" /></template>
          <SpMenuItem @select="picked = 'rename'">Rename</SpMenuItem>
          <SpMenuItem @select="picked = 'keep'">Keep</SpMenuItem>
          <SpMenuItem tone="danger" @select="dialog = true">Delete…</SpMenuItem>
        </SpMenu>
        <SpButton @click="dialog = true">Open the dialog</SpButton>
        <span class="muted">Last choice: {{ picked || "none" }}</span>
      </div>
      <SpNotice dismissible>
        Saved a recording of the last 5 minutes · 41,880 messages · 7.9 MB
        <template #action><a href="#ui">Open it</a></template>
      </SpNotice>
      <SpNotice tone="warning">3 batches not received: the page is too slow.</SpNotice>
      <SpDialog v-model:open="dialog" title="Delete this recording?" tone="danger">
        It is removed from the collector for good, and Sockpit can't bring it back.
        <template #actions>
          <SpButton variant="link">Export for AI first</SpButton>
          <!-- eslint-disable-next-line vuejs-accessibility/no-autofocus -- safe choice of a destructive dialog -->
          <SpButton autofocus @click="dialog = false">Cancel</SpButton>
          <SpButton variant="solid" tone="danger" @click="dialog = false">Delete recording</SpButton>
        </template>
      </SpDialog>
    </SpPanel>

    <SpPanel title="Sparkline and checklist">
      <div class="grid">
        <div class="spark"><SpSparkline :values="SPARK" :marker="12 / 16" color="var(--kind-in)" /></div>
        <SpChecklist
          :items="[
            { key: 'a', label: 'Page loaded', state: 'done' },
            { key: 'b', label: 'Opening the live channel to', detail: 'localhost:4700', state: 'active' },
            { key: 'c', label: 'Listing recordings', state: 'pending' },
            { key: 'd', label: 'Collector refused the page', state: 'failed' },
          ]"
        />
      </div>
    </SpPanel>

    <SpPanel title="Icons">
      <ul class="icons">
        <li v-for="i in ICONS" :key="i"><SpIcon :name="i" /><code>{{ i }}</code></li>
      </ul>
    </SpPanel>
  </main>
</template>

<style scoped>
.catalog {
  max-width: 1200px;
  margin: 0 auto;
  padding: var(--space-12);
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
}
h1 {
  font-size: var(--text-2xl);
  font-weight: var(--weight-semibold);
}
header p {
  margin-top: var(--space-2);
  color: var(--color-text-muted);
}
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-5);
  padding: var(--space-3) 0;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: var(--space-8);
  align-items: start;
}
.swatches,
.icons {
  list-style: none;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: var(--space-4) var(--space-8);
  font-size: var(--text-sm);
}
.swatches li,
.icons li {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
.swatch {
  width: 28px;
  height: 20px;
  border-radius: var(--radius-sm);
  box-shadow: 0 0 0 1px var(--color-border-strong);
}
.t-2xl {
  font-size: var(--text-2xl);
  font-weight: var(--weight-semibold);
}
.t-xl {
  font-size: var(--text-xl);
  font-weight: var(--weight-semibold);
}
.muted {
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
.rec-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--color-recording);
}
.spark {
  padding: var(--space-4);
  border-radius: var(--radius-lg);
  background: var(--color-surface-raised);
}
:deep(.sp-notice) {
  margin-top: var(--space-4);
}
</style>
