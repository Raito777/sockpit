/**
 * Keyboard shortcuts for the whole page. Ignored while typing in a field, and when a modifier
 * (Ctrl, Alt, Meta) is held, so browser shortcuts keep working.
 * Keys are `KeyboardEvent.key` values: " ", "ArrowLeft", "j", "/"…
 */

import { getCurrentScope, onScopeDispose, toValue, type MaybeRefOrGetter } from "vue";

export type HotkeyMap = Record<string, (ev: KeyboardEvent) => void>;

export function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  const type = (target as HTMLInputElement).type;
  return !["button", "checkbox", "radio", "range", "submit", "reset"].includes(type);
}

export function useHotkeys(keys: MaybeRefOrGetter<HotkeyMap>, enabled: MaybeRefOrGetter<boolean> = true) {
  const onKey = (ev: KeyboardEvent) => {
    if (!toValue(enabled) || ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (isTyping(ev.target)) return;
    // Inside a dialog, only the dialog's own keys apply.
    if (ev.target instanceof Element && ev.target.closest("dialog[open], [role=menu]")) return;
    const handler = toValue(keys)[ev.key.length === 1 ? ev.key.toLowerCase() : ev.key];
    if (!handler) return;
    ev.preventDefault();
    handler(ev);
  };
  document.addEventListener("keydown", onKey);
  const stop = () => document.removeEventListener("keydown", onKey);
  if (getCurrentScope()) onScopeDispose(stop);
  return stop;
}
