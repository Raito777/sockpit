<script setup lang="ts">
/**
 * Carte en Canvas 2D : serveur au centre, groupes en grappes, clients en points. Un client de
 * plusieurs groupes est relié à chacune de ses grappes (ou placé entre elles) : deux joueurs qui
 * partagent un groupe y sont reliés. Chaque message est une particule qui va de l'émetteur au
 * destinataire. La carte suit le curseur de la frise : en relecture, elle montre qui était dans
 * quel groupe à cet instant, et ses particules ralentissent ou accélèrent avec la lecture.
 * Animée (requestAnimationFrame) en direct et pendant la lecture ; figée en pause.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { ObsEvent } from "@sockpit/protocol";
import { groupsOf, type Recording } from "../data/recording.js";
import { PARTICLE_BUDGET, highlight, layout, particles, traffic, type MapLayout, type ParticleKind } from "../data/map.js";

const props = withDefaults(defineProps<{
  recording: Recording;
  version: number;
  cursor: number | null;
  selected: ObsEvent | null;
  live?: boolean;
  playing?: boolean;
  speed?: number;
}>(), { live: false, playing: false, speed: 1 });
const emit = defineEmits<{ "select-client": [sid: string]; "select-group": [group: string] }>();

const canvas = ref<HTMLCanvasElement>();
const drawMs = ref(0);
const particleCount = ref(0);
const groupedMode = ref(false);
let L: MapLayout | undefined;
let layoutKey = "";
let layoutAt = 0;
let size = { w: 300, h: 300 };
let resize: ResizeObserver | undefined;
let raf = 0;
/** décalage entre l'horloge du jeu et celle de la page, en direct (absorbe le retard des lots) */
let liveDelay: number | undefined;
/** pour la lecture : heure du curseur et moment où il a bougé (interpolation entre deux pas) */
let cursorAt = { t: 0, wall: 0 };
/** survol : un client ou une grappe */
let hover: { kind: "client"; sid: string } | { kind: "group"; group: string } | null = null;
let mouse = { x: 0, y: 0 };

const COLORS: Record<ParticleKind, string> = {
  in: "#1c7ed6",
  out: "#ae3ec9",
  bcast: "#f08c00",
  join: "#2f9e44",
  leave: "#868e96",
};
const PULSE: Record<string, string> = { wire: "#e03131", connect: "#2f9e44", disconnect: "#868e96", trigger: "#e03131" };

const animating = () => props.live || props.playing;

/** Heure affichée : en direct un peu derrière le dernier lot ; en lecture, entre deux pas du curseur. */
function displayTime(): number {
  const events = props.recording.events;
  const lastT = events.length ? events[events.length - 1].t : 0;
  if (props.live) return liveDelay === undefined ? lastT : Date.now() - liveDelay;
  const t = props.cursor ?? lastT;
  if (props.playing) return t + Math.min(performance.now() - cursorAt.wall, 120) * props.speed;
  return t;
}

/** Disposition pour l'instant `T` : refaite quand les groupes changent, au plus 5 fois par seconde en mouvement. */
function layoutFor(T: number): MapLayout {
  const now = performance.now();
  if (L && animating() && now - layoutAt < 200) return L;
  const state = props.recording.stateAt(T);
  if (!L || state.key !== layoutKey) {
    const { groups, loose } = groupsOf(state.clients);
    L = layout(groups, loose);
    layoutKey = state.key;
  }
  layoutAt = now;
  return L;
}

function draw() {
  const el = canvas.value;
  const ctx = el?.getContext("2d");
  if (!el || !ctx) return;
  const started = performance.now();
  const rec = props.recording;
  const events = rec.events;
  const T = displayTime();
  const M = layoutFor(T);
  const slow = traffic(events, T, 1_000).slow;

  const dpr = window.devicePixelRatio || 1;
  const { w, h } = size;
  if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) { el.width = Math.round(w * dpr); el.height = Math.round(h * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const side = Math.min(w, h);
  const ox = (w - side) / 2;
  const oy = (h - side) / 2;
  const X = (x: number) => ox + x * side;
  const Y = (y: number) => oy + y * side;
  const style = getComputedStyle(el);
  const muted = style.getPropertyValue("--muted").trim() || "#888";
  const text = style.getPropertyValue("--text").trim() || "#222";
  const accent = style.getPropertyValue("--accent").trim() || "#1c7ed6";
  const dot = Math.max(1.5, Math.min(4, side / 160));

  // Ce que le survol met en avant : groupes, clients et liens concernés.
  const hotGroups = new Set<string>();
  const hotClients = new Set<string>();
  if (hover?.kind === "group") {
    hotGroups.add(hover.group);
    for (const sid of M.members.get(hover.group) ?? []) hotClients.add(sid);
  } else if (hover?.kind === "client") {
    const sid = hover.sid;
    hotClients.add(sid);
    // Ses grappes seulement : un groupe de fond mettrait tout le monde en avant.
    const gs = M.multi.get(sid) ?? [...M.members].filter(([g, m]) => M.groups.has(g) && m.includes(sid)).map(([g]) => g);
    for (const g of gs) {
      hotGroups.add(g);
      for (const sid of M.members.get(g) ?? []) hotClients.add(sid);
    }
  }

  // Grappes.
  ctx.lineWidth = 1;
  for (const [g, c] of M.groups) {
    const hot = hotGroups.has(g);
    ctx.strokeStyle = hot ? accent : muted;
    ctx.globalAlpha = hot ? 0.9 : 0.35;
    ctx.beginPath(); ctx.arc(X(c.x), Y(c.y), c.r * side, 0, Math.PI * 2); ctx.stroke();
    if (hot) { ctx.globalAlpha = 0.08; ctx.fillStyle = accent; ctx.fill(); }
  }
  ctx.globalAlpha = 1;
  // Groupes de fond (presque tout le monde) : un anneau autour de la carte, avec leur effectif.
  ctx.font = "10px system-ui, sans-serif";
  for (const [g, c] of M.backgrounds) {
    const hot = hotGroups.has(g);
    ctx.strokeStyle = hot ? accent : muted;
    ctx.globalAlpha = hot ? 0.9 : 0.45;
    ctx.lineWidth = hot ? 2 : 1;
    ctx.beginPath(); ctx.arc(X(c.x), Y(c.y), c.r * side, 0, Math.PI * 2); ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = muted;
    ctx.fillText(`${short(g)} · ${c.size} membres (fond)`, X(c.x) + 6, Y(c.y - c.r) + 12 + [...M.backgrounds.keys()].indexOf(g) * 12);
  }
  ctx.lineWidth = 1;
  // Nombre de membres au centre de chaque grappe (lisible jusqu'à une trentaine de groupes).
  if (M.groups.size <= 30 && side > 200) {
    ctx.font = "10px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = muted;
    for (const c of M.groups.values()) ctx.fillText(String(c.size), X(c.x), Y(c.y) - c.r * side - 7);
    ctx.textAlign = "start";
    ctx.textBaseline = "alphabetic";
  }

  // Liens d'appartenance : un client de plusieurs groupes → chacune de ses autres grappes.
  if (M.links.length) {
    ctx.lineWidth = 1;
    ctx.strokeStyle = muted;
    ctx.globalAlpha = M.links.length > 600 ? 0.1 : M.links.length > 150 ? 0.2 : 0.4;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    const hotLinks: [number, number, number, number][] = [];
    for (const { sid, group } of M.links) {
      const p = M.clients.get(sid);
      const c = M.groups.get(group);
      if (!p || !c) continue;
      if (hotGroups.has(group) && (hover?.kind === "group" || hotClients.has(sid))) { hotLinks.push([X(p.x), Y(p.y), X(c.x), Y(c.y)]); continue; }
      ctx.moveTo(X(p.x), Y(p.y)); ctx.lineTo(X(c.x), Y(c.y));
    }
    ctx.stroke();
    if (hotLinks.length) {
      ctx.globalAlpha = 0.85;
      ctx.strokeStyle = accent;
      ctx.beginPath();
      for (const [a, b, c, d] of hotLinks) { ctx.moveTo(a, b); ctx.lineTo(c, d); }
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  // Clients : un seul chemin par couleur. Clients de plusieurs groupes cerclés.
  ctx.fillStyle = text;
  ctx.globalAlpha = hotClients.size ? 0.35 : 1;
  ctx.beginPath();
  for (const [sid, p] of M.clients) if (!slow.has(sid) && !hotClients.has(sid)) { ctx.moveTo(X(p.x) + dot, Y(p.y)); ctx.arc(X(p.x), Y(p.y), dot, 0, Math.PI * 2); }
  ctx.fill();
  ctx.globalAlpha = 1;
  if (hotClients.size) {
    ctx.fillStyle = accent;
    ctx.beginPath();
    for (const sid of hotClients) { const p = M.clients.get(sid); if (p && !slow.has(sid)) { ctx.moveTo(X(p.x) + dot * 1.3, Y(p.y)); ctx.arc(X(p.x), Y(p.y), dot * 1.3, 0, Math.PI * 2); } }
    ctx.fill();
  }
  if (M.multi.size) {
    ctx.strokeStyle = text;
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const sid of M.multi.keys()) { const p = M.clients.get(sid); if (p) { ctx.moveTo(X(p.x) + dot + 1.5, Y(p.y)); ctx.arc(X(p.x), Y(p.y), dot + 1.5, 0, Math.PI * 2); } }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  ctx.fillStyle = "#e03131";
  ctx.beginPath();
  for (const sid of slow) { const p = M.clients.get(sid); if (p) { ctx.moveTo(X(p.x) + dot * 1.6, Y(p.y)); ctx.arc(X(p.x), Y(p.y), dot * 1.6, 0, Math.PI * 2); } }
  ctx.fill();
  // Serveur.
  ctx.fillStyle = "#1c7ed6";
  ctx.beginPath(); ctx.arc(X(0.5), Y(0.5), dot * 3, 0, Math.PI * 2); ctx.fill();

  // Particules : une traînée par message en vol (une par destinataire pour une diffusion).
  const P = particles(events, T, M, { grouped: groupedMode.value });
  // Hystérésis : regroupé au-delà du seuil, une particule par destinataire bien en dessous.
  if (!groupedMode.value && P.load > PARTICLE_BUDGET) groupedMode.value = true;
  else if (groupedMode.value && P.load < PARTICLE_BUDGET * 0.6) groupedMode.value = false;
  particleCount.value = P.count;
  // Traînée discrète, tête bien visible ; une particule qui représente une grappe entière est
  // un peu plus grosse (taille plafonnée, sinon 1 000 joueurs donnent une gerbe illisible).
  ctx.lineCap = "round";
  const head = Math.max(1.6, Math.min(3, side / 220));
  for (const kind of Object.keys(P.streaks) as ParticleKind[]) {
    const s = P.streaks[kind];
    if (!s.length) continue;
    ctx.strokeStyle = COLORS[kind];
    ctx.fillStyle = COLORS[kind];
    ctx.lineWidth = 1.2;
    ctx.globalAlpha = P.count > 800 ? 0.2 : 0.4;
    ctx.beginPath();
    for (let i = 0; i < s.length; i += 4) { ctx.moveTo(X(s[i]), Y(s[i + 1])); ctx.lineTo(X(s[i + 2]), Y(s[i + 3])); }
    ctx.stroke();
    ctx.globalAlpha = P.count > 800 ? 0.75 : 0.95;
    ctx.beginPath();
    for (let i = 0; i < s.length; i += 4) {
      const w = P.heavy[kind][i / 4];
      const r = w > 1 ? Math.min(head * 1.8, head + Math.log2(w) * 0.4) : head;
      const x = X(s[i + 2]);
      const y = Y(s[i + 3]);
      ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, Math.PI * 2);
    }
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  // Anneaux : écriture retardée, connexion, départ, déclenchement.
  ctx.lineWidth = 1.5;
  for (const p of P.pulses) {
    ctx.strokeStyle = PULSE[p.kind];
    ctx.globalAlpha = 1 - p.p;
    const r = p.kind === "trigger" ? dot * 3 + p.p * side * 0.25 : dot + p.p * dot * 5;
    ctx.beginPath(); ctx.arc(X(p.x), Y(p.y), r, 0, Math.PI * 2); ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // Message sélectionné : son chemin et ses destinataires, bien visibles.
  const hl = props.selected ? highlight(props.selected, M) : undefined;
  if (hl) {
    ctx.strokeStyle = accent;
    ctx.fillStyle = accent;
    ctx.lineWidth = 3;
    ctx.beginPath();
    for (const [a, b] of hl.segments) { ctx.moveTo(X(a.x), Y(a.y)); ctx.lineTo(X(b.x), Y(b.y)); }
    ctx.stroke();
    for (const c of hl.rings) { ctx.beginPath(); ctx.arc(X(c.x), Y(c.y), c.r * side + 3, 0, Math.PI * 2); ctx.stroke(); }
    for (const p of hl.points) { ctx.beginPath(); ctx.arc(X(p.x), Y(p.y), dot * 2.2, 0, Math.PI * 2); ctx.fill(); }
  }

  // Infobulle du survol (texte venu du jeu : fillText, jamais de HTML).
  const tip = tooltip(M);
  if (tip.length) {
    ctx.font = "12px system-ui, sans-serif";
    const tw = Math.max(...tip.map((l) => ctx.measureText(l).width)) + 12;
    const th = tip.length * 16 + 6;
    const tx = Math.min(w - tw - 4, mouse.x + 12);
    const ty = Math.min(h - th - 4, mouse.y + 12);
    ctx.fillStyle = style.getPropertyValue("--panel").trim() || "#fff";
    ctx.strokeStyle = muted;
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.95;
    ctx.fillRect(tx, ty, tw, th);
    ctx.globalAlpha = 1;
    ctx.strokeRect(tx, ty, tw, th);
    ctx.fillStyle = text;
    tip.forEach((l, i) => ctx.fillText(l, tx + 6, ty + 16 + i * 16));
  }

  const ms = performance.now() - started;
  drawMs.value = Math.round((drawMs.value * 0.9 + ms * 0.1) * 10) / 10;
}

const short = (g: string) => (g.length > 16 ? `${g.slice(0, 15)}…` : g);

function tooltip(M: MapLayout): string[] {
  // Survol d'un joueur parti ou d'un groupe disparu (autre instant, autre enregistrement) : oublié.
  if (hover && (hover.kind === "client" ? !M.clients.has(hover.sid) : !M.groups.has(hover.group) && !M.backgrounds.has(hover.group))) hover = null;
  if (!hover) return [];
  if (hover.kind === "group") {
    const members = M.members.get(hover.group) ?? [];
    const shared = members.filter((sid) => M.multi.has(sid)).length;
    const bg = M.backgrounds.has(hover.group);
    return [
      `groupe ${short(hover.group)}${bg ? " (fond : presque tous les joueurs)" : ""}`,
      `${members.length} membre${members.length > 1 ? "s" : ""}`,
      ...(shared && !bg ? [`dont ${shared} aussi dans d'autres groupes`] : []),
    ];
  }
  const sid = hover.sid;
  const c = props.recording.stateAt(displayTime()).clients.get(sid);
  const gs = c ? [...c.groups] : [];
  const list = (xs: string[]) => `${xs.slice(0, 3).map(short).join(", ")}${xs.length > 3 ? ` +${xs.length - 3}` : ""}`;
  const clusters = gs.filter((g) => M.groups.has(g));
  const inbox = gs.filter((g) => M.inboxes.has(g));
  const bgs = gs.filter((g) => M.backgrounds.has(g));
  return [
    c?.label ? `${c.label} (${sid.slice(0, 8)}…)` : sid,
    ...(clusters.length ? [`groupe${clusters.length > 1 ? "s" : ""} : ${list(clusters)}`] : []),
    ...(bgs.length ? [`fond : ${list(bgs)}`] : []),
    ...(inbox.length ? [`room privée : ${list(inbox)}`] : []),
    ...(gs.length ? [] : ["sans groupe"]),
  ];
}

/** Ce qui est sous la souris : un client (à 8 px près), sinon une grappe. */
function hit(ev: MouseEvent): typeof hover {
  if (!L || !canvas.value) return null;
  const rect = canvas.value.getBoundingClientRect();
  const side = Math.min(size.w, size.h);
  const x = (ev.clientX - rect.left - (size.w - side) / 2) / side;
  const y = (ev.clientY - rect.top - (size.h - side) / 2) / side;
  let best: string | undefined;
  let bestD = (8 / side) ** 2;
  for (const [sid, p] of L.clients) {
    const d = (p.x - x) ** 2 + (p.y - y) ** 2;
    if (d < bestD) { bestD = d; best = sid; }
  }
  if (best) return { kind: "client", sid: best };
  for (const [g, c] of L.groups) if ((c.x - x) ** 2 + (c.y - y) ** 2 <= c.r * c.r) return { kind: "group", group: g };
  // Anneau d'un groupe de fond, à quelques pixels près.
  const d = Math.hypot(x - 0.5, y - 0.5);
  for (const [g, c] of L.backgrounds) if (Math.abs(d - c.r) <= 5 / side) return { kind: "group", group: g };
  return null;
}

function onClick(ev: MouseEvent) {
  const h = hit(ev);
  if (h?.kind === "client") emit("select-client", h.sid);
  else if (h?.kind === "group") emit("select-group", h.group);
}

function onMove(ev: MouseEvent) {
  const rect = canvas.value!.getBoundingClientRect();
  mouse = { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  const h = hit(ev);
  const changed = JSON.stringify(h) !== JSON.stringify(hover);
  hover = h;
  if (canvas.value) canvas.value.style.cursor = h ? "pointer" : "crosshair";
  if (changed || hover) redraw();
}

function onLeave() {
  hover = null;
  redraw();
}

/** Boucle d'animation : en direct et pendant la lecture ; sinon un dessin par changement. */
function frame() {
  raf = 0;
  draw();
  if (animating()) raf = requestAnimationFrame(frame);
}
function redraw() {
  if (raf) return;
  if (animating()) raf = requestAnimationFrame(frame);
  else draw();
}

onMounted(() => {
  const el = canvas.value!;
  resize = new ResizeObserver(() => {
    size = { w: el.clientWidth || 300, h: el.clientHeight || 300 };
    redraw();
  });
  resize.observe(el);
  redraw();
});
watch(() => props.version, () => {
  // En direct : l'heure affichée suit l'arrivée des lots, avec une petite marge.
  const events = props.recording.events;
  if (!events.length) return;
  const lag = Date.now() - events[events.length - 1].t + 150;
  liveDelay = liveDelay === undefined || Math.abs(lag - liveDelay) > 2_000 ? lag : liveDelay * 0.9 + lag * 0.1;
  if (!animating()) redraw();
});
watch(() => props.cursor, (t) => {
  cursorAt = { t: t ?? 0, wall: performance.now() };
  if (!animating()) { layoutAt = 0; redraw(); }
});
watch(() => [props.live, props.playing, props.selected, props.recording], () => { layoutAt = 0; redraw(); });
onBeforeUnmount(() => {
  resize?.disconnect();
  if (raf) cancelAnimationFrame(raf);
});
defineExpose({ drawMs, particleCount });

const legend = computed(() => [
  { color: COLORS.in, label: "reçu (joueur → serveur)" },
  { color: COLORS.out, label: "envoi direct" },
  { color: COLORS.bcast, label: "diffusion" },
  { color: COLORS.join, label: "entrée / sortie de groupe" },
  { color: "#e03131", label: "écriture retardée" },
]);
</script>

<template>
  <div class="map">
    <div class="area"><canvas ref="canvas" aria-label="Carte : serveur au centre, groupes en grappes, joueurs en points, messages en particules" @click="onClick" @mousemove="onMove" @mouseleave="onLeave" /></div>
    <ul class="legend">
      <li v-for="l in legend" :key="l.label"><i :style="{ background: l.color }" />{{ l.label }}</li>
      <li><i class="link" />autre groupe du joueur</li>
      <li class="perf">{{ particleCount }} particules{{ groupedMode ? " (regroupées par groupe)" : "" }} · dessin {{ drawMs }} ms</li>
    </ul>
  </div>
</template>

<style scoped>
.map { display: flex; flex-direction: column; border: 1px solid var(--line); border-radius: 6px; min-height: 0; }
.area { position: relative; flex: 1; min-height: 0; }
canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; cursor: crosshair; }
.legend { display: flex; flex-wrap: wrap; gap: 2px 12px; margin: 0; padding: 4px 8px; list-style: none; font-size: 11px; color: var(--muted); border-top: 1px solid var(--line); }
.legend li { display: flex; align-items: center; gap: 5px; line-height: 15px; }
.legend i { display: inline-block; width: 8px; height: 8px; border-radius: 50%; }
.legend i.link { width: 12px; height: 0; border-radius: 0; border-top: 1px dashed var(--muted); }
.perf { margin-left: auto; font-size: 11px; color: var(--muted); }
</style>
