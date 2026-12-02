<script setup lang="ts">
/**
 * Sign-in (collector protected by SOCKPIT_PASSWORD): first visit, wrong password with the tries
 * left, too many tries with the time to wait, or a session that ended. Messages from the
 * collector are shown as text.
 */
import { computed, onMounted, ref } from "vue";
import type { LoginError } from "../../composables/useConnection.js";
import { SpButton, SpTextField, useNow } from "../../ui/index.js";

const { signIn, expired = false } = defineProps<{
  signIn: (password: string) => Promise<LoginError | null>;
  /** signed out by the collector (session over), rather than a first visit */
  expired?: boolean;
}>();
const emit = defineEmits<{ done: [] }>();

const password = ref("");
const error = ref<LoginError | null>(null);
const busy = ref(false);
const field = ref<InstanceType<typeof SpTextField> | null>(null);
const now = useNow();

const lockedFor = computed(() => {
  const at = error.value?.retryAt;
  const t = Math.max(now.value, Date.now());
  return at && at > t ? Math.ceil((at - t) / 60_000) : 0;
});
const message = computed(() => {
  const e = error.value;
  if (!e) return "";
  if (lockedFor.value) return `Too many wrong passwords from this address. Try again in ${lockedFor.value} minute${lockedFor.value > 1 ? "s" : ""}.`;
  if (e.triesLeft === 0) return "Wrong password. That was the last try: wait 15 minutes before the next one.";
  if (e.triesLeft !== undefined) return `Wrong password. ${e.triesLeft} ${e.triesLeft === 1 ? "try" : "tries"} left, then a 15-minute pause.`;
  return e.message;
});

async function submit() {
  if (busy.value || lockedFor.value) return;
  busy.value = true;
  error.value = null;
  const err = await signIn(password.value);
  busy.value = false;
  if (err) {
    error.value = err;
    field.value?.focus();
    return;
  }
  password.value = "";
  emit("done");
}

onMounted(() => field.value?.focus());
</script>

<template>
  <main class="signin">
    <div class="card">
      <div class="brand">
        <div class="logo" aria-hidden="true">logo</div>
        <span class="name">Sockpit</span>
      </div>
      <p class="tagline">The flight recorder for your WebSocket and Socket.IO traffic.</p>
      <form @submit.prevent="submit">
        <h1>Sign in to Sockpit</h1>
        <p v-if="expired" class="info">You were signed out. A session lasts 7 days, and restarting the collector ends every session.</p>
        <!-- for password managers: a single account, no username -->
        <input type="text" name="username" autocomplete="username" value="sockpit" aria-label="Username" hidden readonly />
        <SpTextField ref="field" v-model="password" label="Password" type="password" autocomplete="current-password" required :error="message || undefined" :disabled="lockedFor > 0" />
        <SpButton variant="solid" size="lg" type="submit" :disabled="busy || lockedFor > 0">{{ busy ? "Signing in…" : "Sign in" }}</SpButton>
      </form>
      <p class="foot">You stay signed in for 7 days on this browser. The password is the one set with <code>SOCKPIT_PASSWORD</code> on the collector.</p>
    </div>
  </main>
</template>

<style scoped>
.signin {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100%;
  padding: var(--space-12);
}
.card {
  width: min(400px, 100%);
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
  width: 36px;
  height: 36px;
  border: 1.5px dashed var(--color-text-faint);
  border-radius: var(--radius-md);
  font-size: var(--text-xs);
  color: var(--color-text-muted);
}
.name {
  font-size: var(--text-2xl);
  font-weight: var(--weight-bold);
}
.tagline {
  margin-top: var(--space-4);
  color: var(--color-text-muted);
}
form {
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
  margin-top: var(--space-12);
  padding: var(--space-12);
  border-radius: var(--radius-xl);
  background: var(--color-surface);
  box-shadow: var(--shadow-panel);
}
h1 {
  font-size: var(--text-xl);
  font-weight: var(--weight-semibold);
}
.info {
  margin-top: calc(-1 * var(--space-4));
  font-size: var(--text-md);
  line-height: var(--leading-relaxed);
  color: var(--color-text-secondary);
}
.foot {
  margin-top: var(--space-8);
  font-size: var(--text-md);
  line-height: var(--leading-relaxed);
  color: var(--color-text-muted);
}
code {
  color: var(--color-text);
}
</style>
