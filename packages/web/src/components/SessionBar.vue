<script setup lang="ts">
/**
 * Sessions enregistrées par le collecteur : figer les dernières minutes, enregistrer jusqu'à
 * l'arrêt, ouvrir une session pour la relire, la supprimer.
 */
import { computed, onBeforeUnmount, ref } from "vue";
import type { SessionInfo, StorageInfo } from "../data/live.js";
import { formatBytes } from "../data/describe.js";

const props = defineProps<{ sessions: SessionInfo[]; current: SessionInfo | null; recording: SessionInfo | null; storage?: StorageInfo | null }>();
const emit = defineEmits<{ freeze: []; record: []; stop: []; open: [id: number]; remove: [id: number] }>();

const KIND: Record<SessionInfo["kind"], string> = { freeze: "figée", manual: "enregistrée", trigger: "déclenchement" };

const dateFmt = new Intl.DateTimeFormat("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const nf = new Intl.NumberFormat("fr-FR");

function duration(s: SessionInfo): string {
  const end = s.endedAt ?? Date.now();
  const sec = Math.max(0, Math.round((end - s.startedAt) / 1000));
  return sec >= 60 ? `${Math.floor(sec / 60)} min ${String(sec % 60).padStart(2, "0")} s` : `${sec} s`;
}

/** Libellé d'une session : genre, date, nom ou raison, durée, événements, poids. Texte brut (la raison vient du jeu). */
function label(s: SessionInfo): string {
  const what = s.name || s.reason || "";
  const by = s.origin === "mcp" ? " (IA)" : "";
  const size = s.bytes !== undefined ? ` · ≈ ${formatBytes(s.bytes)}` : "";
  return `${dateFmt.format(s.startedAt)} · ${KIND[s.kind]}${by}${what ? ` · ${what}` : ""} · ${duration(s)} · ${nf.format(s.events)} évts${size}`;
}

// Fichier des sessions : sa taille, et la place libre (le fichier ne rétrécit pas quand on supprime).
const fileLabel = computed(() => {
  const st = props.storage;
  if (!st) return "";
  return `fichier ${formatBytes(st.fileBytes)}${st.freeBytes > 1024 * 1024 ? ` (dont ${formatBytes(st.freeBytes)} libres)` : ""}`;
});
const fileTitle = "Taille du fichier SQLite des sessions (data/sockpit.db). La place des sessions supprimées est réutilisée par les suivantes. Le poids de chaque session est estimé au prorata de ses événements.";

// Export pour une IA : un fichier SQLite avec la seule session ouverte, qui se décrit lui-même.
const exportUrl = computed(() => (props.current ? `/api/sessions/${props.current.id}/export` : ""));

// Résumé en Markdown, à coller dans une conversation.
const copied = ref("");
async function copySummary() {
  if (!props.current) return;
  try {
    const res = await fetch(`/api/sessions/${props.current.id}/summary?format=md`, { method: "GET" });
    if (!res.ok) throw new Error(String(res.status));
    await navigator.clipboard.writeText(await res.text());
    copied.value = "Résumé copié";
  } catch {
    copied.value = "Copie impossible";
  }
  setTimeout(() => (copied.value = ""), 2_000);
}

// Chronomètre de l'enregistrement en cours.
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
  if (props.current && window.confirm("Supprimer définitivement cette session ?")) emit("remove", props.current.id);
}
</script>

<template>
  <div class="sessions">
    <button title="Enregistre les dernières minutes gardées par le collecteur" @click="emit('freeze')">Figer les 5 dernières minutes</button>
    <button v-if="!recording" @click="emit('record')">● Enregistrer</button>
    <button v-else class="rec" @click="emit('stop')">■ Arrêter ({{ elapsed }}<template v-if="recording.bytes !== undefined"> · ≈ {{ formatBytes(recording.bytes) }}</template>)</button>
    <select :value="current?.id ?? ''" aria-label="Sessions enregistrées" @change="onPick">
      <option value="">Sessions enregistrées ({{ sessions.length }})</option>
      <option v-for="s in sessions" :key="s.id" :value="s.id">{{ label(s) }}</option>
    </select>
    <a v-if="current" class="button" :href="exportUrl" download title="Fichier SQLite de cette session, avec sa description et son résumé : à donner tel quel à une IA">Exporter pour une IA</a>
    <button v-if="current" title="Résumé de la session en Markdown, à coller dans une conversation" @click="copySummary">{{ copied || "Copier le résumé" }}</button>
    <span v-if="current && current.bytes !== undefined" class="size" title="Place occupée par cette session dans le fichier (estimation)">≈ {{ formatBytes(current.bytes) }}</span>
    <button v-if="current" class="danger" @click="onRemove">Supprimer</button>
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
</style>
