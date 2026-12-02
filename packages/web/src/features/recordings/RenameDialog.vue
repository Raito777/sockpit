<script setup lang="ts">
/** Renames a recording (plain text, 120 characters at most). An empty name brings back the default title. */
import { nextTick, ref, watch } from "vue";
import { SpButton, SpDialog, SpTextField } from "../../ui/index.js";

const open = defineModel<boolean>("open", { required: true });
const { name } = defineProps<{ name: string }>();
const emit = defineEmits<{ save: [name: string] }>();

const value = ref("");
const field = ref<InstanceType<typeof SpTextField> | null>(null);

watch(open, async (isOpen) => {
  if (!isOpen) return;
  value.value = name;
  await nextTick();
  field.value?.focus();
});

function save() {
  emit("save", value.value.slice(0, 120));
  open.value = false;
}
</script>

<template>
  <SpDialog v-model:open="open" title="Rename this recording">
    <form id="rename-recording" @submit.prevent="save">
      <SpTextField ref="field" v-model="value" label="Name" hint="Leave empty to use the error or the kind of recording." />
    </form>
    <template #actions>
      <SpButton @click="open = false">Cancel</SpButton>
      <SpButton variant="solid" type="submit" form="rename-recording">Save</SpButton>
    </template>
  </SpDialog>
</template>
