<script setup lang="ts">
/**
 * Panel: a rounded surface with an optional header (title, actions) and a body.
 * Rendered as a labelled <section> (a landmark screen readers can jump to).
 */
import { useId } from "vue";

const { title, label, flush = false, as = "section" } = defineProps<{
  /** visible title (h2) */
  title?: string;
  /** accessible name when there is no visible title */
  label?: string;
  /** body without padding (lists, canvas) */
  flush?: boolean;
  as?: "section" | "div";
}>();
const titleId = useId();
</script>

<template>
  <component
    :is="as"
    class="sp-panel"
    :aria-labelledby="title ? titleId : undefined"
    :aria-label="title ? undefined : label"
  >
    <header v-if="title || $slots.header || $slots.actions" class="head">
      <slot name="header">
        <h2 :id="titleId" class="title">{{ title }}</h2>
      </slot>
      <div v-if="$slots.actions" class="actions"><slot name="actions" /></div>
    </header>
    <div class="body" :class="{ flush }"><slot /></div>
  </component>
</template>

<style scoped>
.sp-panel {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-radius: var(--radius-xl);
  background: var(--color-surface);
  box-shadow: var(--shadow-panel);
  overflow: hidden;
}
.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-5);
  min-height: 44px;
  padding: var(--space-5) var(--space-7);
  border-bottom: 1px solid var(--color-border);
}
.title {
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
}
.actions {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
.body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: var(--space-6) var(--space-8);
}
.body.flush {
  padding: 0;
}
</style>
