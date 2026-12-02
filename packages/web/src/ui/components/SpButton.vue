<script setup lang="ts">
/**
 * Button (or link styled as a button when `href` is set).
 *
 * variant: solid (main action), outline (secondary), soft (small inline action such as Copy),
 *          ghost (quiet text button), link (looks like a link)
 * tone:    neutral, warning (record, the error), danger (destructive)
 * An icon-only button (`iconOnly`) must have a `label`: it becomes its accessible name.
 */
import { computed } from "vue";

export type ButtonVariant = "solid" | "outline" | "soft" | "ghost" | "link";
export type ButtonTone = "neutral" | "warning" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

const {
  variant = "outline",
  tone = "neutral",
  size = "md",
  type = "button",
  iconOnly = false,
  round = false,
  label,
  href,
  download,
  disabled = false,
  // explicit default: without it Vue casts an absent boolean prop to false (and aria-pressed="false" would show)
  pressed = undefined,
} = defineProps<{
  variant?: ButtonVariant;
  tone?: ButtonTone;
  size?: ButtonSize;
  type?: "button" | "submit" | "reset";
  /** square button holding only an icon (needs `label`) */
  iconOnly?: boolean;
  /** circle (play button) */
  round?: boolean;
  /** accessible name, required with `iconOnly` */
  label?: string;
  href?: string;
  download?: string | boolean;
  disabled?: boolean;
  /** toggle button state (aria-pressed); leave undefined for a plain button */
  pressed?: boolean;
}>();

const emit = defineEmits<{ click: [ev: MouseEvent] }>();

if (import.meta.env.DEV && iconOnly && !label) console.warn("SpButton: an icon-only button needs a label");

const classes = computed(() => [`v-${variant}`, `t-${tone}`, `s-${size}`, { icon: iconOnly, round }]);

function onClick(ev: MouseEvent) {
  if (disabled) {
    ev.preventDefault();
    return;
  }
  emit("click", ev);
}
</script>

<template>
  <a
    v-if="href && !disabled"
    class="sp-button"
    :class="classes"
    :href="href"
    :download="download === true ? '' : download || undefined"
    :aria-label="label"
    @click="onClick"
  >
    <slot />
  </a>
  <button
    v-else
    class="sp-button"
    :class="classes"
    :type="type"
    :disabled="disabled"
    :aria-label="label"
    :aria-pressed="pressed === undefined ? undefined : pressed"
    @click="onClick"
  >
    <slot />
  </button>
</template>

<style scoped>
.sp-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-4);
  flex: none;
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--color-text);
  font-weight: var(--weight-semibold);
  line-height: 1;
  white-space: nowrap;
  text-decoration: none;
  transition:
    background-color var(--duration-fast) var(--easing),
    border-color var(--duration-fast) var(--easing),
    color var(--duration-fast) var(--easing);
}

.s-sm {
  height: var(--control-height-sm);
  padding: 0 var(--space-5);
  font-size: var(--text-md);
  border-radius: var(--radius-sm);
}
.s-md {
  height: 40px;
  padding: 0 var(--space-8);
  font-size: var(--text-base);
}
.s-lg {
  height: var(--control-height-lg);
  padding: 0 var(--space-10);
  font-size: var(--text-lg);
}
.icon {
  padding: 0;
}
.icon.s-sm {
  width: var(--control-height-sm);
}
.icon.s-md {
  width: 40px;
}
.icon.s-lg {
  width: var(--control-height-lg);
}
.round {
  border-radius: 50%;
}

/* solid */
.v-solid.t-neutral {
  background: var(--color-text);
  color: var(--color-text-inverse);
}
.v-solid.t-neutral:hover:not(:disabled) {
  background: var(--white);
}
.v-solid.t-warning {
  background: var(--color-warning);
  color: var(--color-text-inverse);
}
.v-solid.t-danger {
  background: var(--color-danger);
  color: var(--color-text-inverse);
}
.v-solid:hover:not(:disabled) {
  filter: brightness(1.08);
}

/* outline */
.v-outline {
  border-color: var(--color-border-strong);
}
.v-outline:hover:not(:disabled) {
  background: var(--color-surface-raised);
}
.v-outline.t-warning {
  border-color: var(--color-warning);
  color: var(--color-warning-text);
}
.v-outline.t-danger {
  border-color: var(--color-danger);
  color: var(--color-danger-text);
}
.v-outline[aria-pressed="true"] {
  background: var(--color-control-pressed);
  border-color: var(--color-control-pressed-border);
}

/* soft */
.v-soft {
  background: var(--color-control);
  font-weight: var(--weight-medium);
}
.v-soft:hover:not(:disabled) {
  background: var(--color-control-pressed-border);
}

/* ghost */
.v-ghost {
  color: var(--color-text-secondary);
  font-weight: var(--weight-regular);
  padding-inline: var(--space-2);
}
.v-ghost.icon {
  padding: 0;
}
.v-ghost:hover:not(:disabled) {
  color: var(--color-text);
  background: var(--color-surface-raised);
}
.v-ghost.t-warning {
  color: var(--color-error-text);
  font-weight: var(--weight-semibold);
}
.v-ghost.t-danger {
  color: var(--color-danger-text);
}

/* link */
.v-link {
  height: auto;
  padding: var(--space-2) 0;
  color: var(--color-link);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.v-link:hover:not(:disabled) {
  color: var(--color-link-hover);
}

.sp-button:disabled {
  opacity: 0.5;
}
</style>
