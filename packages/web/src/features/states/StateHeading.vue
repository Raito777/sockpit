<script setup lang="ts">
/** Header of a state screen (connecting, waiting, unreachable, disconnected): a title and a status. */
import { SpStatus } from "../../ui/index.js";
import AppHeader from "../shell/AppHeader.vue";

const { title, subtitle, status, tone = "off", showMode = true } = defineProps<{
  title: string;
  subtitle?: string;
  status?: string;
  tone?: "neutral" | "live" | "recording" | "error" | "off";
  showMode?: boolean;
}>();
</script>

<template>
  <AppHeader :show-mode="showMode">
    <h1 class="h1">{{ title }}</h1>
    <p v-if="subtitle" class="sub">{{ subtitle }}</p>
    <template #status>
      <SpStatus v-if="status" :tone="tone" announce>{{ status }}</SpStatus>
    </template>
  </AppHeader>
</template>

<style scoped>
.h1 {
  font-size: var(--text-2xl);
  font-weight: var(--weight-semibold);
  line-height: var(--leading-tight);
}
.sub {
  margin-top: var(--space-1);
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
</style>
