/**
 * Actions on a recording that need a confirmation or a form (delete, rename), asked from
 * anywhere (list, header) and answered by a single pair of dialogs (RecordingDialogs).
 */

import { inject, provide, shallowRef, type InjectionKey } from "vue";
import type { SessionInfo } from "../../data/live.js";
import type { Sockpit } from "../../composables/useSockpit.js";

export function createRecordingActions(s: Sockpit) {
  const toDelete = shallowRef<SessionInfo | null>(null);
  const toRename = shallowRef<SessionInfo | null>(null);

  return {
    toDelete,
    toRename,
    askDelete: (x: SessionInfo) => (toDelete.value = x),
    askRename: (x: SessionInfo) => (toRename.value = x),
    keep: (x: SessionInfo, kept: boolean) => s.library.keep(x.id, kept),
    /** an export protects the recording (decision Q34): the collector keeps it */
    exported: () => setTimeout(() => void s.library.refresh(), 1_500),
    confirmDelete: (id: number) => s.deleteSession(id),
    rename: (name: string) => (toRename.value ? s.library.rename(toRename.value.id, name) : undefined),
  };
}

export type RecordingActions = ReturnType<typeof createRecordingActions>;

const KEY: InjectionKey<RecordingActions> = Symbol("recording-actions");

export function provideRecordingActions(s: Sockpit): RecordingActions {
  const a = createRecordingActions(s);
  provide(KEY, a);
  return a;
}

export function useRecordingActions(): RecordingActions {
  const a = inject(KEY);
  if (!a) throw new Error("useRecordingActions() without provideRecordingActions()");
  return a;
}
