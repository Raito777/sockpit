<script setup lang="ts">
/**
 * Sessions recorded by the collector: freeze the last minutes, record until
 * stopped, open a session to replay it, delete it.
 */
import { computed, onBeforeUnmount, ref } from "vue";
import type { SessionInfo, StorageInfo } from "../data/live.js";
import { formatBytes } from "../data/describe.js";

const props = defineProps<{ sessions: SessionInfo[]; current: SessionInfo | null; recording: SessionInfo | null; storage?: StorageInfo | null }>();
const emit = defineEmits<{ freeze: []; record: []; stop: []; open: [id: number]; remove: [id: number] }>();

const KIND: Record<SessionInfo["kind"], string> = { freeze: "frozen", manual: "recorded", trigger: "triggered" };

const dateFmt = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const nf = new Intl.NumberFormat("en-US");

function duration(s: SessionInfo): string {
  const end = s.endedAt ?? Date.now();
  const sec = Math.max(0, Math.round((end - s.startedAt) / 1000));
  return sec >= 60 ? `${Math.floor(sec / 60)} min ${String(sec % 60).padStart(2, "0")} s` : `${sec} s`;
}

/** "3 s", "10 min", "2 h 05" */
function span(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec} s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  return `${Math.floor(sec / 3600)} h ${String(Math.round((sec % 3600) / 60)).padStart(2, "0")}`;
}

/** An error that came back: "×347 in 10 min" (recorded once, the repeats only counted). */
function repeats(s: SessionInfo): string {
  if (!s.occurrences || s.occurrences < 2) return "";
  const time = s.firstTriggerAt && s.lastTriggerAt ? ` in ${span(s.lastTriggerAt - s.firstTriggerAt)}` : "";
  return ` · ×${nf.format(s.occurrences)}${time}`;
}

/** Session label: kind, date, name or reason, repeats, duration, events, weight. Plain text (the reason comes from the game). */
function label(s: SessionInfo): string {
  const what = s.name || s.reason || "";
  const by = s.origin === "mcp" ? " (AI)" : "";
  const size = s.bytes !== undefined ? ` · ≈ ${formatBytes(s.bytes)}` : "";
  return `${dateFmt.format(s.startedAt)} · ${KIND[s.kind]}${by}${what ? ` · ${what}` : ""}${repeats(s)} · ${duration(s)} · ${nf.format(s.events)} events${size}`;
}

/** Repeats of the open session, with the time of the last one. */
const repeatTitle = computed(() => {
  const s = props.current;
  if (!s?.occurrences || s.occurrences < 2 || !s.lastTriggerAt) return "";
  return `This error happened ${nf.format(s.occurrences)} times (last: ${dateFmt.format(s.lastTriggerAt)}). It was recorded once; the repeats are only counted, so they don't fill up the recordings. Delete this session to record it again.`;
});

// Sessions file: its size, and the free space (the file doesn't shrink when a session is deleted).
const fileLabel = computed(() => {
  const st = props.storage;
  if (!st) return "";
  return `file ${formatBytes(st.fileBytes)}${st.freeBytes > 1024 * 1024 ? ` (${formatBytes(st.freeBytes)} free)` : ""}`;
});
const fileTitle = "Size of the sessions SQLite file (data/sockpit.db). Space from deleted sessions is reused by the next ones. Each session's weight is estimated in proportion to its events.";

// Export for an AI: a SQLite file with only the open session, which describes itself.
const exportUrl = computed(() => (props.current ? `/api/sessions/${props.current.id}/export` : ""));

// Markdown summary, to paste into a conversation.
const copied = ref("");
async function copySummary() {
  if (!props.current) return;
  try {
    const res = await fetch(`/api/sessions/${props.current.id}/summary?format=md`, { method: "GET" });
    if (!res.ok) throw new Error(String(res.status));
    await navigator.clipboard.writeText(await res.text());
    copied.value = "Summary copied";
  } catch {
    copied.value = "Copy failed";
  }
  setTimeout(() => (copied.value = ""), 2_000);
}

// Timer of the recording in progress.
const now = ref(Date.now());
const tick = setInterval(() => (now.value = Date.now()), 1_000);
onBeforeUnmount(() => clearInterval(tick));
const elapsed = computed(() => {
  if (!props.recording) return "";
  const sec = Math.max(0, Math.round((now.value - props.recording.startedAt) / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
});

function onPick(ev: Event) {
  const id = Number((ev.target as HTMLSelectElement).value);
  if (id) emit("open", id);
}

function onRemove() {
  if (props.current && window.confirm("Permanently delete this session?")) emit("remove", props.current.id);
}
</script>

<template>
  <div class="sessions">
    <button title="Saves the last minutes kept by the collector" @click="emit('freeze')">Freeze the last 5 minutes</button>
    <button v-if="!recording" @click="emit('record')">● Record</button>
    <button v-else class="rec" @click="emit('stop')">■ Stop ({{ elapsed }}<template v-if="recording.bytes !== undefined"> · ≈ {{ formatBytes(recording.bytes) }}</template>)</button>
    <select :value="current?.id ?? ''" aria-label="Recorded sessions" @change="onPick">
      <option value="">Recorded sessions ({{ sessions.length }})</option>
      <option v-for="s in sessions" :key="s.id" :value="s.id">{{ label(s) }}</option>
    </select>
    <a v-if="current" class="button" :href="exportUrl" download title="SQLite file of this session, with its description and summary: hand it as is to an AI">Export for AI</a>
    <button v-if="current" title="Session summary in Markdown, to paste into a conversation" @click="copySummary">{{ copied || "Copy summary" }}</button>
    <span v-if="repeatTitle" class="repeats" :title="repeatTitle">×{{ nf.format(current!.occurrences!) }}</span>
    <span v-if="current && current.bytes !== undefined" class="size" title="Space taken by this session in the file (estimate)">≈ {{ formatBytes(current.bytes) }}</span>
    <button v-if="current" class="danger" @click="onRemove">Delete</button>
    <span v-if="fileLabel" class="size" :title="fileTitle">{{ fileLabel }}</span>
  </div>
</template>

<style scoped>
.sessions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 13px; }
select { max-width: 32em; padding: 3px 6px; border: 1px solid var(--line); border-radius: 4px; background: var(--bg); }
button, .button { padding: 4px 10px; color: inherit; text-decoration: none; border: 1px solid var(--line); background: var(--panel); border-radius: 4px; cursor: pointer; }
.rec { color: #e03131; border-color: #e03131; }
.danger { color: #e03131; }
.size { color: var(--muted); font-size: 12px; }
.repeats { color: #e03131; font-size: 12px; font-weight: 600; cursor: help; }
</style>
