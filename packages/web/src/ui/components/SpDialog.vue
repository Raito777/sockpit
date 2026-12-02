<script setup lang="ts">
/**
 * Modal dialog on the native <dialog> element: the browser traps the focus, closes it on
 * Escape and gives the focus back. `v-model:open` drives it.
 * The element marked `autofocus` in the slots gets the focus (the safe choice, e.g. Cancel).
 */
import { onBeforeUnmount, onMounted, ref, useId, watch } from "vue";

const open = defineModel<boolean>("open", { required: true });
const { title, tone = "neutral" } = defineProps<{ title: string; tone?: "neutral" | "danger" }>();

const el = ref<HTMLDialogElement | null>(null);
const titleId = useId();

function sync(isOpen: boolean) {
  const d = el.value;
  if (!d) return;
  if (isOpen && !d.open) {
    if (typeof d.showModal === "function") d.showModal();
    else d.setAttribute("open", "");
  } else if (!isOpen && d.open) {
    if (typeof d.close === "function") d.close();
    else d.removeAttribute("open");
  }
}

onMounted(() => sync(open.value));
watch(open, sync, { flush: "post" });
onBeforeUnmount(() => sync(false));

/** Closed by the browser (Escape): report it. */
const onClose = () => (open.value = false);

/** Click on the backdrop (outside the panel): close. */
function onClick(ev: MouseEvent) {
  if (ev.target === el.value) open.value = false;
}
</script>

<template>
  <!-- Backdrop click is a mouse shortcut; the keyboard closes with Escape (native). -->
  <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -->
  <dialog ref="el" class="sp-dialog" :class="`t-${tone}`" :aria-labelledby="titleId" @close="onClose" @click="onClick">
    <div v-if="open" class="panel">
      <h2 :id="titleId" class="title">{{ title }}</h2>
      <div class="body"><slot /></div>
      <div v-if="$slots.actions" class="actions"><slot name="actions" /></div>
    </div>
  </dialog>
</template>

<style scoped>
.sp-dialog {
  padding: 0;
  border: 0;
  border-radius: var(--radius-xl);
  background: transparent;
  color: var(--color-text);
  max-width: min(480px, calc(100vw - 32px));
  width: 100%;
}
.sp-dialog::backdrop {
  background: var(--color-overlay);
}
.panel {
  padding: var(--space-12);
  border-radius: var(--radius-xl);
  background: var(--color-surface-raised);
  box-shadow: var(--shadow-popover);
}
.t-danger .panel {
  box-shadow:
    0 0 0 1px var(--color-danger-bg),
    var(--shadow-popover);
}
.title {
  font-size: var(--text-xl);
  font-weight: var(--weight-semibold);
  line-height: var(--leading-tight);
}
.body {
  margin-top: var(--space-6);
  font-size: var(--text-base);
  line-height: var(--leading-relaxed);
  color: var(--color-text-secondary);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-5);
  margin-top: var(--space-12);
}
</style>
