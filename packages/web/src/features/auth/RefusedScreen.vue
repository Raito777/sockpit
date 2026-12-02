<script setup lang="ts">
/**
 * The collector has no password, so it only answers on its own machine: say so, with the
 * address used, and the two ways out (open it locally, or set a password behind HTTPS).
 */
import { SpCopyField } from "../../ui/index.js";

const seenAs = typeof location === "undefined" ? "" : location.host;
const port = typeof location === "undefined" ? "4700" : location.port || "4700";
const ENV = "SOCKPIT_PASSWORD=choose-a-long-passphrase\nSOCKPIT_TRUST_PROXY=1";
</script>

<template>
  <main class="refused">
    <div class="card">
      <div class="brand">
        <div class="logo" aria-hidden="true">logo</div>
        <span class="name">Sockpit</span>
        <span class="tag">Access refused</span>
      </div>
      <h1>Sockpit only answers on this machine</h1>
      <p class="lead">
        You opened it as <code>{{ seenAs }}</code>. No password is set, so the page and its data only answer on <code>localhost</code>. That keeps
        your game's traffic from being read by anyone else on your network.
      </p>
      <p class="safe">Nothing was sent to this page. Your recordings are untouched.</p>

      <div class="ways">
        <section aria-labelledby="local-title">
          <h2 id="local-title">On the machine that runs the collector</h2>
          <p>Open the page from there. It needs no password.</p>
          <SpCopyField :value="`http://localhost:${port}`" label="Copy the local address" />
        </section>
        <section aria-labelledby="remote-title">
          <h2 id="remote-title">From anywhere else</h2>
          <p>Set a password on the collector, then restart it. Put it behind HTTPS (Caddy, nginx or Traefik) and tell it so.</p>
          <p class="label">Environment of the collector</p>
          <SpCopyField block :value="ENV" label="Copy the environment variables" />
          <p class="note">Then this address shows a sign-in page. Game servers on another host also need the same <code>SOCKPIT_TOKEN</code>.</p>
        </section>
      </div>
    </div>
  </main>
</template>

<style scoped>
.refused {
  display: flex;
  justify-content: center;
  min-height: 100%;
  padding: var(--space-16) var(--space-12);
}
.card {
  width: min(860px, 100%);
}
.brand {
  display: flex;
  align-items: center;
  gap: var(--space-5);
}
.logo {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: 1.5px dashed var(--color-text-faint);
  border-radius: var(--radius-md);
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}
.name {
  font-size: 19px;
  font-weight: var(--weight-bold);
}
.tag {
  padding: 1px 8px;
  border-radius: var(--radius-lg);
  background: var(--color-error-bg);
  color: var(--color-error-text);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
}
h1 {
  margin-top: var(--space-16);
  font-size: 26px;
  font-weight: var(--weight-semibold);
  line-height: var(--leading-tight);
}
.lead {
  margin-top: var(--space-6);
  font-size: var(--text-lg);
  line-height: var(--leading-relaxed);
  color: var(--color-text-secondary);
}
.safe {
  margin-top: var(--space-4);
  color: var(--color-text-muted);
}
.ways {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: var(--space-8);
  margin-top: var(--space-12);
}
.ways section {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  padding: var(--space-12);
  border-radius: var(--radius-xl);
  background: var(--color-surface);
  box-shadow: var(--shadow-panel);
}
h2 {
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
}
.ways p {
  line-height: var(--leading-relaxed);
  color: var(--color-text-secondary);
}
.ways .label {
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-text-muted);
}
.ways .note {
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
code {
  color: var(--color-text);
}
</style>
