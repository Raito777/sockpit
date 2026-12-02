<script setup lang="ts">
/**
 * Page layout: header across the top, then recordings (left), work area (centre) and inspector
 * (right). Below ~1,200 px the inspector goes under the work area; below ~800 px everything
 * stacks.
 */
defineSlots<{
  header(): unknown;
  nav?(): unknown;
  default(): unknown;
  aside?(): unknown;
}>();
</script>

<template>
  <div class="shell">
    <slot name="header" />
    <div class="body" :class="{ 'no-aside': !$slots.aside, 'no-nav': !$slots.nav }">
      <div v-if="$slots.nav" class="nav"><slot name="nav" /></div>
      <main class="main"><slot /></main>
      <aside v-if="$slots.aside" class="aside" aria-label="Selected message"><slot name="aside" /></aside>
    </div>
  </div>
</template>

<style scoped>
.shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 256px minmax(0, 1fr) 320px;
  grid-template-areas: "nav main aside";
}
.body.no-aside {
  grid-template-columns: 256px minmax(0, 1fr);
  grid-template-areas: "nav main";
}
.body.no-nav {
  grid-template-columns: minmax(0, 1fr) 320px;
  grid-template-areas: "main aside";
}
.body.no-nav.no-aside {
  grid-template-columns: minmax(0, 1fr);
  grid-template-areas: "main";
}
.nav {
  grid-area: nav;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid var(--color-border);
}
.main {
  grid-area: main;
  display: flex;
  flex-direction: column;
  gap: var(--space-7);
  min-width: 0;
  min-height: 0;
  padding: var(--space-7) var(--space-8);
  overflow: auto;
}
.main > :deep(*) {
  /* panels keep their height: the work area scrolls rather than squeezing them */
  flex-shrink: 0;
}
.aside {
  grid-area: aside;
  min-height: 0;
  overflow-y: auto;
  border-left: 1px solid var(--color-border);
}

@media (max-width: 1199px) {
  .body,
  .body.no-nav {
    grid-template-columns: 240px minmax(0, 1fr);
    /* rows as tall as their content: the page scrolls, nothing is squeezed */
    grid-template-rows: max-content max-content;
    align-content: start;
    grid-template-areas: "nav main" "nav aside";
    overflow-y: auto;
  }
  .body.no-nav {
    grid-template-columns: minmax(0, 1fr);
    grid-template-areas: "main" "aside";
  }
  .nav {
    position: sticky;
    top: 0;
    align-self: start;
    /* the page scrolls: the list stays in view (minus the header) */
    max-height: calc(100dvh - 72px);
    overflow-y: auto;
  }
  .main {
    overflow: visible;
  }
  .aside {
    overflow: visible;
    border-left: 0;
    border-top: 1px solid var(--color-border);
  }
}

@media (max-width: 799px) {
  .body,
  .body.no-nav,
  .body.no-aside {
    display: flex;
    flex-direction: column;
    overflow-y: auto;
  }
  .body > * {
    flex-shrink: 0;
  }
  .nav {
    position: static;
    border-right: 0;
    border-bottom: 1px solid var(--color-border);
    max-height: 40vh;
  }
  .main {
    overflow: visible;
  }
}
</style>
