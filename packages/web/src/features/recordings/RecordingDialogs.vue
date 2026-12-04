<script setup lang="ts">
/** The delete and rename dialogs, shared by the list and the header. */
import { computed } from "vue";
import { useSockpitContext } from "../../composables/useSockpit.js";
import DeleteDialog from "./DeleteDialog.vue";
import RenameDialog from "./RenameDialog.vue";
import { useRecordingActions } from "./actions.js";

const s = useSockpitContext();
const actions = useRecordingActions();

const deleting = computed({
  get: () => actions.toDelete.value !== null,
  set: (v) => {
    if (!v) actions.toDelete.value = null;
  },
});
const renaming = computed({
  get: () => actions.toRename.value !== null,
  set: (v) => {
    if (!v) actions.toRename.value = null;
  },
});
</script>

<template>
  <DeleteDialog
    v-model:open="deleting"
    :session="actions.toDelete.value"
    :export-url="actions.toDelete.value ? s.library.exportUrl(actions.toDelete.value.id) : null"
    @confirm="actions.confirmDelete"
    @exported="actions.exported"
  />
  <RenameDialog v-model:open="renaming" :name="actions.toRename.value?.name ?? ''" @save="actions.rename" />
</template>
