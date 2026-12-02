/**
 * Current time, shared: a single timer for all components that show an elapsed time
 * ("Recording 0:42", "38 s ago"). It runs only while someone uses it.
 */

import { getCurrentScope, onScopeDispose, readonly, ref, type Ref } from "vue";

const now = ref(Date.now());
let users = 0;
let timer: ReturnType<typeof setInterval> | undefined;

export function useNow(): Readonly<Ref<number>> {
  users++;
  if (!timer) {
    now.value = Date.now();
    timer = setInterval(() => (now.value = Date.now()), 1_000);
  }
  const release = () => {
    users--;
    if (users <= 0 && timer) {
      clearInterval(timer);
      timer = undefined;
      users = 0;
    }
  };
  if (getCurrentScope()) onScopeDispose(release);
  return readonly(now);
}
