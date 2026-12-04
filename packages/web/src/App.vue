<script setup lang="ts">
/**
 * Sockpit page. The state (useSockpit) is given to every component; this file only picks the
 * screen and wires the keyboard shortcuts.
 *
 * Source: the collector if it answers (page served by it, or `npm run dev` with the collector
 * running); otherwise the fake game. `?fake` forces the fake game. Online demo (`demo`, given by
 * main.ts in that build only): the fake game and recordings from static files.
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { DemoSetup } from "./demo/setup.js";
import { provideSockpit, useSockpit } from "./composables/useSockpit.js";
import { SMALL } from "./data/generator.js";
import { triggersOf } from "./features/timeline/model.js";
import { useHotkeys } from "./ui/index.js";
import AppShell from "./features/shell/AppShell.vue";
import RecordingList from "./features/recordings/RecordingList.vue";
import RecordingHeading from "./features/recordings/RecordingHeading.vue";
import RecordingDialogs from "./features/recordings/RecordingDialogs.vue";
import { provideRecordingActions } from "./features/recordings/actions.js";
import ReplayTimeline from "./features/timeline/ReplayTimeline.vue";
import LiveHeading from "./features/live/LiveHeading.vue";
import LiveTimeline from "./features/live/LiveTimeline.vue";
import MessageConsole from "./features/console/MessageConsole.vue";
import MapPanel from "./features/map/MapPanel.vue";
import MessageInspector from "./features/inspector/MessageInspector.vue";
import SignInScreen from "./features/auth/SignInScreen.vue";
import RefusedScreen from "./features/auth/RefusedScreen.vue";
import StateHeading from "./features/states/StateHeading.vue";
import ConnectingState from "./features/states/ConnectingState.vue";
import WaitingState from "./features/states/WaitingState.vue";
import UnreachableState from "./features/states/UnreachableState.vue";
import DisconnectedState from "./features/states/DisconnectedState.vue";

const { demo } = defineProps<{ demo?: DemoSetup }>();

const s = provideSockpit(useSockpit(demo ? { transport: demo.transport, onFakeBatch: (b) => demo.transport.record(b) } : {}));
provideRecordingActions(s);

const liveUrl = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live`;
const screen = s.screen;
const workspace = computed(() => screen.value === "live" || screen.value === "replay");
const consoleRef = ref<InstanceType<typeof MessageConsole> | null>(null);

/* ----- Keyboard ----- */

useHotkeys(
  computed(() => ({
    " ": () => {
      if (screen.value === "replay") s.playback.togglePlay();
      else if (screen.value === "live" && s.live.value) s.pause();
      else if (screen.value === "live") s.goLive();
    },
    ArrowLeft: () => s.selection.selectNext(-1),
    ArrowRight: () => s.selection.selectNext(1),
    j: () => {
      const first = triggersOf(s.recording.value)[0];
      if (first) s.select(first);
    },
    "/": () => consoleRef.value?.focusSearch(),
    r: () => {
      if (screen.value !== "live" || (s.source.value === "fake" && !s.library.transport.about?.records)) return;
      if (s.recordingSession.value) void s.stopRecording();
      else void s.startRecording();
    },
  })),
  workspace,
);

/* ----- Start ----- */

const onVisibility = () => s.setHidden(document.visibilityState === "hidden");

onMounted(async () => {
  document.addEventListener("visibilitychange", onVisibility);
  if (demo) return demo.start(s);
  // Does the collector answer? (page served by it, or proxied by Vite in development)
  const auth = new URLSearchParams(location.search).has("fake") ? undefined : await s.authState();
  if (!auth) return s.startFake(SMALL);
  if (auth.refused) s.connection.refuse();
  else if (auth.authenticated) s.connectLive(liveUrl());
  else s.connection.lock();
});
onBeforeUnmount(() => document.removeEventListener("visibilitychange", onVisibility));

function signedIn() {
  s.connectLive(liveUrl());
}
</script>

<template>
  <RefusedScreen v-if="screen === 'refused'" />
  <SignInScreen v-else-if="screen === 'locked'" :sign-in="s.connection.signIn" :expired="s.connection.expired.value" @done="signedIn" />
  <AppShell v-else>
    <template #header>
      <RecordingHeading v-if="screen === 'replay'" />
      <LiveHeading v-else-if="screen === 'live'" />
      <StateHeading v-else-if="screen === 'connecting'" title="Sockpit" :subtitle="`Connecting to ${s.connection.liveAddress() || 'the collector'}…`" :show-mode="false" />
      <StateHeading v-else-if="screen === 'unreachable'" title="Collector unreachable" status="Reconnecting" tone="error" :show-mode="false" />
      <StateHeading
        v-else-if="screen === 'waiting'"
        title="Live traffic"
        :subtitle="`Collector ${s.connection.liveAddress()} · no agent connected`"
        status="Waiting for a game server"
      />
      <StateHeading v-else title="No game server connected" status="Recordings available" />
    </template>

    <template v-if="screen !== 'unreachable'" #nav>
      <RecordingList :max="s.connection.maxSessions.value" />
    </template>

    <template v-if="workspace">
      <component :is="demo.welcome" v-if="demo && screen === 'live'" />
      <ReplayTimeline v-if="screen === 'replay'" />
      <LiveTimeline v-else />
      <div class="work">
        <MessageConsole ref="consoleRef" class="console" :newest-first="screen === 'live'" />
        <MapPanel class="map" />
      </div>
    </template>
    <ConnectingState v-else-if="screen === 'connecting'" />
    <UnreachableState v-else-if="screen === 'unreachable'" />
    <WaitingState v-else-if="screen === 'waiting'" />
    <DisconnectedState v-else />

    <template v-if="workspace" #aside>
      <MessageInspector />
    </template>
  </AppShell>
  <RecordingDialogs />
</template>

<style scoped>
.work {
  flex: 1;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-7);
  min-height: 430px;
}
.console {
  flex: 1 1 360px;
  min-width: 0;
}
.map {
  flex: 1.35 1 420px;
  min-width: 0;
}
</style>
