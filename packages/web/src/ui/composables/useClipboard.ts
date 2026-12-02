/**
 * Copies text to the clipboard and reports it for a short while ("Copied" / "Copy failed").
 * The timer is cleared with the component (onScopeDispose).
 */

import { getCurrentScope, onScopeDispose, ref } from "vue";

export type CopyState = "idle" | "copied" | "failed";

export function useClipboard(resetAfterMs = 2_000) {
  const state = ref<CopyState>("idle");
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function copy(text: string | (() => string | Promise<string>)): Promise<boolean> {
    if (timer) clearTimeout(timer);
    try {
      const value = typeof text === "function" ? await text() : text;
      await navigator.clipboard.writeText(value);
      state.value = "copied";
    } catch {
      state.value = "failed";
    }
    timer = setTimeout(() => (state.value = "idle"), resetAfterMs);
    return state.value === "copied";
  }

  if (getCurrentScope()) onScopeDispose(() => timer && clearTimeout(timer));

  return { state, copy };
}
