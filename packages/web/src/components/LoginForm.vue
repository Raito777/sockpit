<script setup lang="ts">
/** Écran de connexion : collecteur protégé par un mot de passe (SOCKPIT_PASSWORD). */
import { ref } from "vue";

const props = defineProps<{ login: (password: string) => Promise<string | null> }>();
const emit = defineEmits<{ done: [] }>();

const password = ref("");
const error = ref("");
const busy = ref(false);

async function submit() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  const err = await props.login(password.value);
  busy.value = false;
  if (err) {
    error.value = err;
    return;
  }
  password.value = "";
  emit("done");
}
</script>

<template>
  <div class="login">
    <form @submit.prevent="submit">
      <h1>Sockpit</h1>
      <p>Ce collecteur est protégé par un mot de passe.</p>
      <!-- pour les gestionnaires de mots de passe : un seul compte, sans nom d'utilisateur -->
      <input type="text" name="username" autocomplete="username" value="sockpit" hidden readonly />
      <label>
        Mot de passe
        <input v-model="password" type="password" autocomplete="current-password" autofocus required />
      </label>
      <button type="submit" :disabled="busy">{{ busy ? "Connexion…" : "Se connecter" }}</button>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
    </form>
  </div>
</template>

<style scoped>
.login { display: flex; align-items: center; justify-content: center; height: 100%; }
form { display: flex; flex-direction: column; gap: 12px; width: 300px; padding: 24px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); }
h1 { font-size: 20px; margin: 0; }
p { margin: 0; font-size: 14px; color: var(--muted); }
label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
input { padding: 6px 8px; border: 1px solid var(--line); border-radius: 4px; background: var(--bg); color: inherit; }
button { padding: 6px 10px; border: 1px solid var(--line); background: var(--bg); border-radius: 4px; cursor: pointer; color: inherit; }
.error { color: #e03131; }
</style>
