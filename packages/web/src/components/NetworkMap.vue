<script setup lang="ts">
/**
 * Carte en Canvas 2D : serveur au centre, groupes en grappes, clients en points.
 * Trait client → serveur pour ses messages, serveur → grappe pour les diffusions, épaisseur
 * selon le volume de la dernière seconde avant le curseur. Point rouge : écriture retardée.
 * Redessinée à chaque lot (10 fois par seconde au plus), pas en continu.
 */
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { ObsEvent } from "@sockpit/protocol";
import type { Recording } from "../data/recording.js";
import { highlight, layout, traffic, type MapLayout } from "../data/map.js";

const props = defineProps<{ recording: Recording; version: number; cursor: number | null; selected: ObsEvent | null }>();
const emit = defineEmits<{ "select-client": [sid: string] }>();

const canvas = ref<HTMLCanvasElement>();
const drawMs = ref(0);
let current: MapLayout | undefined;
let size = { w: 300, h: 300 };
let resize: ResizeObserver | undefined;

function draw() {
  const el = canvas.value;
  const ctx = el?.getContext("2d");
  if (!el || !ctx) return;
  const started = performance.now();
  const rec = props.recording;
  const groups = rec.groups();
  const loose = [...rec.clients.values()].filter((c) => c.groups.size === 0).map((c) => c.sid);
  const L = (current = layout(groups, loose));
  const events = rec.events;
  const t = props.cursor ?? (events.length ? events[events.length - 1].t : 0);
  const tr = traffic(events, t, 1_000);

  const dpr = window.devicePixelRatio || 1;
  const { w, h } = size;
  if (el.width !== Math.round(w * dpr)) { el.width = Math.round(w * dpr); el.height = Math.round(h * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const side = Math.min(w, h);
  const ox = (w - side) / 2;
  const oy = (h - side) / 2;
  const X = (x: number) => ox + x * side;
  const Y = (y: number) => oy + y * side;
  const style = getComputedStyle(el);
  const muted = style.getPropertyValue("--muted") || "#888";

  // Diffusions : serveur → grappe.
  ctx.lineCap = "round";
  for (const [g, n] of tr.toGroup) {
    const c = L.groups.get(g);
    if (!c) continue;
    ctx.strokeStyle = "rgba(240, 140, 0, 0.55)";
    ctx.lineWidth = Math.min(8, 0.6 + Math.log2(1 + n) * 0.7);
    ctx.beginPath(); ctx.moveTo(X(0.5), Y(0.5)); ctx.lineTo(X(c.x), Y(c.y)); ctx.stroke();
  }
  // Messages des clients : client → serveur (un seul chemin, regroupé).
  ctx.strokeStyle = "rgba(28, 126, 214, 0.35)";
  ctx.lineWidth = 0.7;
  ctx.beginPath();
  for (const sid of tr.up.keys()) {
    const p = L.clients.get(sid);
    if (p) { ctx.moveTo(X(p.x), Y(p.y)); ctx.lineTo(X(0.5), Y(0.5)); }
  }
  ctx.stroke();
  // Envois directs : serveur → client.
  ctx.strokeStyle = "rgba(174, 62, 201, 0.6)";
  ctx.beginPath();
  for (const sid of tr.down.keys()) {
    const p = L.clients.get(sid);
    if (p) { ctx.moveTo(X(0.5), Y(0.5)); ctx.lineTo(X(p.x), Y(p.y)); }
  }
  ctx.stroke();

  // Grappes.
  ctx.strokeStyle = muted;
  ctx.globalAlpha = 0.35;
  for (const c of L.groups.values()) { ctx.beginPath(); ctx.arc(X(c.x), Y(c.y), c.r * side, 0, Math.PI * 2); ctx.stroke(); }
  ctx.globalAlpha = 1;
  // Clients : un seul chemin par couleur.
  const dot = Math.max(1.5, Math.min(4, side / 160));
  ctx.fillStyle = style.getPropertyValue("--text") || "#222";
  ctx.beginPath();
  for (const [sid, p] of L.clients) if (!tr.slow.has(sid)) { ctx.moveTo(X(p.x) + dot, Y(p.y)); ctx.arc(X(p.x), Y(p.y), dot, 0, Math.PI * 2); }
  ctx.fill();
  ctx.fillStyle = "#e03131";
  ctx.beginPath();
  for (const sid of tr.slow) { const p = L.clients.get(sid); if (p) { ctx.moveTo(X(p.x) + dot * 1.6, Y(p.y)); ctx.arc(X(p.x), Y(p.y), dot * 1.6, 0, Math.PI * 2); } }
  ctx.fill();
  // Serveur.
  ctx.fillStyle = "#1c7ed6";
  ctx.beginPath(); ctx.arc(X(0.5), Y(0.5), dot * 3, 0, Math.PI * 2); ctx.fill();

  // Message sélectionné : son chemin et ses destinataires, bien visibles.
  const hl = props.selected ? highlight(props.selected, L) : undefined;
  if (hl) {
    const accent = style.getPropertyValue("--accent") || "#1c7ed6";
    ctx.strokeStyle = accent;
    ctx.fillStyle = accent;
    ctx.lineWidth = 3;
    ctx.beginPath();
    for (const [a, b] of hl.segments) { ctx.moveTo(X(a.x), Y(a.y)); ctx.lineTo(X(b.x), Y(b.y)); }
    ctx.stroke();
    for (const c of hl.rings) { ctx.beginPath(); ctx.arc(X(c.x), Y(c.y), c.r * side + 3, 0, Math.PI * 2); ctx.stroke(); }
    for (const p of hl.points) { ctx.beginPath(); ctx.arc(X(p.x), Y(p.y), dot * 2.2, 0, Math.PI * 2); ctx.fill(); }
  }
  drawMs.value = Math.round((performance.now() - started) * 10) / 10;
}

function onClick(ev: MouseEvent) {
  if (!current || !canvas.value) return;
  const rect = canvas.value.getBoundingClientRect();
  const side = Math.min(size.w, size.h);
  const x = (ev.clientX - rect.left - (size.w - side) / 2) / side;
  const y = (ev.clientY - rect.top - (size.h - side) / 2) / side;
  let best: string | undefined;
  let bestD = (8 / side) ** 2;
  for (const [sid, p] of current.clients) {
    const d = (p.x - x) ** 2 + (p.y - y) ** 2;
    if (d < bestD) { bestD = d; best = sid; }
  }
  if (best) emit("select-client", best);
}

onMounted(() => {
  const el = canvas.value!;
  resize = new ResizeObserver(() => {
    size = { w: el.clientWidth || 300, h: el.clientHeight || 300 };
    draw();
  });
  resize.observe(el);
  draw();
});
watch(() => [props.version, props.cursor, props.selected], draw);
onBeforeUnmount(() => resize?.disconnect());
defineExpose({ drawMs });
</script>

<template>
  <div class="map">
    <canvas ref="canvas" aria-label="Carte : serveur au centre, groupes en grappes, joueurs en points" @click="onClick" />
    <span class="perf">dessin {{ drawMs }} ms</span>
  </div>
</template>

<style scoped>
.map { position: relative; border: 1px solid var(--line); border-radius: 6px; min-height: 0; }
canvas { width: 100%; height: 100%; display: block; cursor: crosshair; }
.perf { position: absolute; right: 6px; bottom: 4px; font-size: 11px; color: var(--muted); }
</style>
