<script setup lang="ts">
/**
 * Labelled text field with an error message tied to it (aria-describedby, aria-invalid).
 * A password field gets a Show / Hide button.
 */
import { computed, ref, useId } from "vue";

const model = defineModel<string>({ required: true });
const {
  label,
  type = "text",
  error,
  hint,
  autocomplete,
  required = false,
  disabled = false,
} = defineProps<{
  label: string;
  type?: "text" | "password" | "email";
  error?: string;
  hint?: string;
  autocomplete?: string;
  required?: boolean;
  disabled?: boolean;
}>();

const id = useId();
const shown = ref(false);
const inputType = computed(() => (type === "password" && shown.value ? "text" : type));
const describedBy = computed(() => [error ? `${id}-error` : "", hint ? `${id}-hint` : ""].filter(Boolean).join(" ") || undefined);
const input = ref<HTMLInputElement | null>(null);
defineExpose({ focus: () => input.value?.focus() });
</script>

<template>
  <div class="sp-field" :class="{ invalid: !!error }">
    <label :for="id" class="label">{{ label }}</label>
    <div class="control">
      <input
        :id="id"
        ref="input"
        v-model="model"
        :type="inputType"
        :autocomplete="autocomplete"
        :required="required"
        :disabled="disabled"
        :aria-invalid="error ? true : undefined"
        :aria-describedby="describedBy"
      />
      <button v-if="type === 'password'" type="button" class="show" :aria-pressed="shown" @click="shown = !shown">
        {{ shown ? "Hide" : "Show" }}
      </button>
    </div>
    <p v-if="error" :id="`${id}-error`" class="error" role="alert">{{ error }}</p>
    <p v-if="hint" :id="`${id}-hint`" class="hint">{{ hint }}</p>
  </div>
</template>

<style scoped>
.sp-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.label {
  font-size: var(--text-md);
  font-weight: var(--weight-semibold);
}
.control {
  display: flex;
  align-items: center;
  height: var(--control-height-lg);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
  box-shadow: 0 0 0 1px var(--color-border-strong);
}
.control:focus-within {
  box-shadow: 0 0 0 2px var(--color-focus);
}
.invalid .control {
  box-shadow: 0 0 0 1px var(--color-error-text);
}
input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0 var(--space-6);
  border: 0;
  outline: 0;
  background: transparent;
  font-size: var(--text-lg);
}
.show {
  margin-right: var(--space-3);
  padding: var(--space-3) var(--space-5);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-secondary);
  font-size: var(--text-md);
}
.show:hover {
  background: var(--color-surface-raised);
}
.error {
  font-size: var(--text-md);
  color: var(--color-error-text);
}
.hint {
  font-size: var(--text-md);
  color: var(--color-text-muted);
}
</style>
