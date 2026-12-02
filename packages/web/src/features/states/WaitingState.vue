<script setup lang="ts">
/** The collector runs but no game sends traffic, and nothing is recorded yet: how to connect one. */
import { SpCopyField } from "../../ui/index.js";
import { INSTALL, powershellCommand, unixCommand } from "./commands.js";
</script>

<template>
  <section class="waiting" aria-labelledby="waiting-title">
    <h1 id="waiting-title">Connect a game server</h1>
    <p class="lead">
      The collector is running, but no game is sending traffic. Start your Node server with the Sockpit agent loaded. It needs no change in your code.
    </p>

    <ol class="steps">
      <li>
        <span class="n">1.</span>
        <div>
          <p>Install the agent in the game's folder:</p>
          <SpCopyField :value="INSTALL" label="Copy the install command" />
        </div>
      </li>
      <li>
        <span class="n">2.</span>
        <div class="cmds">
          <p>Start the game with it loaded:</p>
          <p class="os">Linux and macOS</p>
          <SpCopyField block :value="unixCommand()" label="Copy the Linux and macOS command" />
          <p class="os">Windows PowerShell</p>
          <SpCopyField block :value="powershellCommand()" label="Copy the PowerShell commands" />
        </div>
      </li>
    </ol>

    <p class="note">
      This page updates by itself as soon as the first batch arrives. If the collector has a token, set <code>SOCKPIT_TOKEN</code> on the game too.
    </p>
    <p class="note">Using something other than Socket.IO? Plain <code>ws</code> is next.</p>
  </section>
</template>

<style scoped>
.waiting {
  max-width: 760px;
  padding: var(--space-12);
  border-radius: var(--radius-xl);
  background: var(--color-surface);
  box-shadow: var(--shadow-panel);
}
h1 {
  font-size: 22px;
  font-weight: var(--weight-semibold);
}
.lead {
  margin-top: var(--space-4);
  line-height: var(--leading-relaxed);
  color: var(--color-text-secondary);
}
.steps {
  display: flex;
  flex-direction: column;
  gap: var(--space-10);
  margin: var(--space-12) 0 var(--space-8);
  padding: 0;
  list-style: none;
}
.steps li {
  display: flex;
  gap: var(--space-6);
}
.steps li > div {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.n {
  font-weight: var(--weight-semibold);
  color: var(--color-text-muted);
}
.os {
  margin-top: var(--space-2);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  color: var(--color-text-muted);
}
.note {
  margin-top: var(--space-4);
  font-size: var(--text-md);
  line-height: var(--leading-relaxed);
  color: var(--color-text-muted);
}
code {
  color: var(--color-text);
}
</style>
