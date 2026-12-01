<script setup lang="ts">
/**
 * Timeline (uPlot): volume per second. A click places the cursor, which drives the console and the detail.
 */
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";

const props = defineProps<{
  /** [seconds, received, direct sends, broadcasts, deliveries] */
  data: [number[], number[], number[], number[], number[]];
  /** cursor (ms); null = live */
  cursor: number | null;
  live: boolean;
}>();
const emit = defineEmits<{ seek: [t: number] }>();

const box = ref<HTMLDivElement>();
let plot: uPlot | undefined;
let resize: ResizeObserver | undefined;

/** Vertical cursor line (live: the last second). */
const cursorLine: uPlot.Plugin = {
  hooks: {
    draw: [
      (u) => {
        const xs = u.data[0];
        if (!xs.length) return;
        const t = props.cursor === null ? xs[xs.length - 1] : props.cursor / 1000;
        const x = u.valToPos(t, "x", true);
        const ctx = u.ctx;
        ctx.save();
        ctx.strokeStyle = props.live ? "#2f9e44" : "#e8590c";
        ctx.lineWidth = 2 * devicePixelRatio;
        ctx.beginPath();
        ctx.moveTo(x, u.bbox.top);
        ctx.lineTo(x, u.bbox.top + u.bbox.height);
        ctx.stroke();
        ctx.restore();
      },
    ],
  },
};

/** Number with comma thousands separators. */
const nf = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const num = (_u: uPlot, v: number | null) => (v == null ? "--" : nf.format(v));

/**
 * Without hover, the legend shows the values of the cursor's second (the last one when live)
 * instead of "--".
 */
function legendAtCursor(u: uPlot) {
  if (u.cursor.idx != null) return;
  const xs = u.data[0];
  if (!xs.length) return;
  const t = props.cursor === null ? xs[xs.length - 1] : Math.floor(props.cursor / 1000);
  let idx = xs.length - 1;
  while (idx > 0 && xs[idx] > t) idx--;
  u.setLegend({ idx }, false);
}

/** Readable time (hh:mm:ss) of a second since the epoch. */
function hms(s: number): string {
  const d = new Date(s * 1000);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

function options(width: number): uPlot.Options {
  return {
    width,
    height: 170,
    plugins: [cursorLine, { hooks: { setCursor: [(u) => legendAtCursor(u)] } }],
    cursor: { drag: { x: false, y: false } },
    scales: { x: { time: true }, y: { range: (_u, _min, max) => [0, Math.max(1, max * 1.1)] } },
    axes: [
      { stroke: "currentColor", grid: { stroke: "rgba(128,128,128,.15)" }, space: 80, incrs: [1, 2, 5, 10, 15, 30, 60, 120, 300, 600], values: (_u, splits) => splits.map(hms) },
      { stroke: "currentColor", grid: { stroke: "rgba(128,128,128,.15)" }, size: 55, values: (u, splits) => splits.map((v) => num(u, v)) },
      { scale: "d", side: 1, stroke: "currentColor", grid: { show: false }, size: 65, values: (u, splits) => splits.map((v) => num(u, v)) },
    ],
    series: [
      { label: "time", value: (_u, v) => (v == null ? "--" : hms(v)) },
      { label: "received/s", stroke: "#1c7ed6", width: 1.5, value: num },
      { label: "sent/s", stroke: "#ae3ec9", width: 1.5, value: num },
      { label: "broadcast/s", stroke: "#f08c00", width: 1.5, value: num },
      { label: "deliveries/s", stroke: "#868e96", width: 1, dash: [4, 4], scale: "d", value: num },
    ],
  };
}

onMounted(() => {
  const el = box.value!;
  plot = new uPlot(options(el.clientWidth || 600), props.data, el);
  plot.over.addEventListener("click", () => {
    if (!plot || plot.cursor.left === undefined || plot.cursor.left < 0) return;
    emit("seek", Math.round(plot.posToVal(plot.cursor.left, "x") * 1000));
  });
  resize = new ResizeObserver(() => plot?.setSize({ width: el.clientWidth, height: 170 }));
  resize.observe(el);
});

watch(() => props.data, (d) => {
  if (!plot) return;
  plot.setData(d);
  legendAtCursor(plot);
});
watch(() => [props.cursor, props.live], () => {
  if (!plot) return;
  plot.redraw(false);
  legendAtCursor(plot);
});

onBeforeUnmount(() => {
  resize?.disconnect();
  plot?.destroy();
});
</script>

<template>
  <div ref="box" class="timeline" aria-label="Timeline: messages per second" />
</template>

<style scoped>
.timeline { width: 100%; min-height: 200px; }
</style>
