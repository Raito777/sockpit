<script setup lang="ts">
/**
 * Menu button: a trigger and a popup list of actions (role="menu").
 * Keyboard: Enter/Space/↓ opens and focuses the first item, ↑ ↓ Home End move,
 * Escape closes and gives focus back to the trigger. A click outside closes it.
 * Items are `SpMenuItem` in the default slot.
 */
import { nextTick, provide, ref, useId } from "vue";
import SpButton, { type ButtonSize, type ButtonVariant } from "./SpButton.vue";
import { useDisclosure } from "../composables/useDisclosure.js";
import { MENU } from "./menu.js";

const {
  label,
  variant = "outline",
  size = "md",
  iconOnly = false,
  align = "end",
  width = 280,
} = defineProps<{
  /** accessible name of the trigger (and of the menu) */
  label: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  iconOnly?: boolean;
  /** side the popup is aligned to */
  align?: "start" | "end";
  /** popup width (px) */
  width?: number;
}>();

const root = ref<HTMLElement | null>(null);
const list = ref<HTMLElement | null>(null);
const menuId = useId();

const { open, close } = useDisclosure([root], (reason) => {
  if (reason !== "outside") triggerEl()?.focus();
});

const triggerEl = () => root.value?.querySelector<HTMLElement>(":scope > .sp-button");
const items = () => [...(list.value?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? [])];

async function show(focus: "first" | "last" = "first") {
  open.value = true;
  await nextTick();
  const all = items();
  (focus === "first" ? all[0] : all[all.length - 1])?.focus();
}

function onTrigger() {
  if (open.value) close();
  else void show();
}

function onTriggerKey(ev: KeyboardEvent) {
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    ev.preventDefault();
    void show(ev.key === "ArrowDown" ? "first" : "last");
  }
}

function onListKey(ev: KeyboardEvent) {
  const all = items();
  const i = all.indexOf(document.activeElement as HTMLElement);
  const go = (j: number) => all[(j + all.length) % all.length]?.focus();
  if (ev.key === "ArrowDown") go(i + 1);
  else if (ev.key === "ArrowUp") go(i - 1);
  else if (ev.key === "Home") go(0);
  else if (ev.key === "End") go(all.length - 1);
  else if (ev.key === "Tab") close("outside");
  else return;
  if (ev.key !== "Tab") ev.preventDefault();
}

provide(MENU, { close: () => close("manual") });
</script>

<template>
  <div ref="root" class="sp-menu">
    <SpButton
      :variant="variant"
      :size="size"
      :icon-only="iconOnly"
      :label="iconOnly ? label : undefined"
      aria-haspopup="menu"
      :aria-expanded="open"
      :aria-controls="open ? menuId : undefined"
      :pressed="variant === 'outline' && open ? true : undefined"
      @click="onTrigger"
      @keydown="onTriggerKey"
    >
      <slot name="trigger" :open="open" />
    </SpButton>
    <div
      v-if="open"
      :id="menuId"
      ref="list"
      class="popup"
      :class="`a-${align}`"
      role="menu"
      tabindex="-1"
      :aria-label="label"
      :style="{ width: `${width}px` }"
      @keydown="onListKey"
    >
      <slot />
    </div>
  </div>
</template>

<style scoped>
.sp-menu {
  position: relative;
  display: inline-flex;
}
.popup {
  position: absolute;
  top: calc(100% + 6px);
  z-index: var(--z-popover);
  display: flex;
  flex-direction: column;
  padding: var(--space-3);
  border-radius: var(--radius-xl);
  background: var(--color-surface-raised);
  box-shadow: var(--shadow-popover);
}
.a-end {
  right: 0;
}
.a-start {
  left: 0;
}
</style>
