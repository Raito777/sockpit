<script setup lang="ts">
/**
 * Sessions enregistrées par le collecteur : figer les dernières minutes, enregistrer jusqu'à
 * l'arrêt, ouvrir une session pour la relire, la supprimer.
 */
import { computed, onBeforeUnmount, ref } from "vue";
import type { SessionInfo } from "../data/live.js";

const props = defineProps<{ sessions: SessionInfo[]; current: SessionInfo | null; recording: SessionInfo | null }>();
const emit = defineEmits<{ freeze: []; record: []; stop: []; open: [id: number]; remove: [id: number] }>();

const KIND: Record<SessionInfo["kind"], string> = { freeze: "figée", manual: "enregistrée", trigger: "déclenchement" };

const dateFmt = new Intl.DateTimeFormat("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const nf = new Intl.NumberFormat("fr-FR");

function duration(s: SessionInfo): string {
  const end = s.endedAt ?? Date.now();
  const sec = Math.max(0, Math.round((end - s.startedAt) / 1000));
  return sec >= 60 ? `${Math.floor(sec / 60)} min ${String(sec % 60).padStart(2, "0")} s` : `${sec} s`;
}

/** Libellé d'une session : genre, date, nom ou raison, taille. Texte brut (la raison vient du jeu). */
function label(s: SessionInfo): string {
  const what = s.name || s.reason || "";
  const by = s.origin === "mcp" ? " (IA)" : "";
  return `${dateFmt.format(s.startedAt)} · ${KIND[s.kind]}${by}${what ? ` · ${what}` : ""} · ${duration(s)} · ${nf.format(s.events)} évts`;
}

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
    <button v-else class="rec" @click="emit('stop')">■ Arrêter ({{ elapsed }})</button>
    <select :value="current?.id ?? ''" aria-label="Sessions enregistrées" @change="onPick">
      <option value="">Sessions enregistrées ({{ sessions.length }})</option>
      <option v-for="s in sessions" :key="s.id" :value="s.id">{{ label(s) }}</option>
    </select>
    <a v-if="current" class="button" :href="exportUrl" download title="Fichier SQLite de cette session, avec sa description et son résumé : à donner tel quel à une IA">Exporter pour une IA</a>
    <button v-if="current" title="Résumé de la session en Markdown, à coller dans une conversation" @click="copySummary">{{ copied || "Copier le résumé" }}</button>
    <button v-if="current" class="danger" @click="onRemove">Supprimer</button>
  </div>
</template>

<style scoped>
.sessions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 13px; }
select { max-width: 32em; padding: 3px 6px; border: 1px solid var(--line); border-radius: 4px; background: var(--bg); }
button, .button { padding: 4px 10px; color: inherit; text-decoration: none; border: 1px solid var(--line); background: var(--panel); border-radius: 4px; cursor: pointer; }
.rec { color: #e03131; border-color: #e03131; }
.danger { color: #e03131; }
</style>
