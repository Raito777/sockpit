<script setup lang="ts">
/**
 * Menu entry: a title and, optionally, a line explaining it. A link when `href` is set
 * (download of an export). Choosing it closes the menu.
 */
import { inject } from "vue";
import { MENU } from "./menu.js";

const { description, href, download, tone = "neutral", disabled = false } = defineProps<{
  description?: string;
  href?: string;
  download?: string | boolean;
  tone?: "neutral" | "danger";
  disabled?: boolean;
}>();
const emit = defineEmits<{ select: [] }>();
const menu = inject(MENU, undefined);

function choose(ev: Event) {
  if (disabled) {
    ev.preventDefault();
    return;
  }
  emit("select");
  menu?.close();
}

function onKey(ev: KeyboardEvent) {
  if (href) return;
  if (ev.key === "Enter" || ev.key === " ") {
    ev.preventDefault();
    choose(ev);
  }
}
</script>

<template>
  <component
    :is="href ? 'a' : 'div'"
    class="sp-menu-item"
    :class="`t-${tone}`"
    role="menuitem"
    tabindex="-1"
    :href="href"
    :download="href ? (download === true ? '' : download || undefined) : undefined"
    :aria-disabled="disabled || undefined"
    @click="choose"
    @keydown="onKey"
  >
    <span class="title"><slot /></span>
    <span v-if="description" class="description">{{ description }}</span>
  </component>
</template>

<style scoped>
.sp-menu-item {
  display: block;
  padding: var(--space-5) var(--space-6);
  border-radius: var(--radius-md);
  color: var(--color-text);
  text-decoration: none;
  cursor: pointer;
  outline-offset: -2px;
}
.sp-menu-item:hover,
.sp-menu-item:focus {
  background: var(--color-control-pressed);
  color: var(--color-text);
}
.sp-menu-item[aria-disabled="true"] {
  opacity: 0.5;
  cursor: not-allowed;
}
.title {
  display: block;
  font-weight: var(--weight-semibold);
}
.t-danger .title {
  color: var(--color-danger-text);
}
.description {
  display: block;
  margin-top: var(--space-1);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-text-muted);
}
</style>
