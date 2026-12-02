/**
 * Open / closed state of a popover (menu): closes on Escape and on a click outside the given
 * elements. Listeners only exist while open, and are removed with the component.
 */

import { getCurrentScope, onScopeDispose, ref, watch, type Ref } from "vue";

export function useDisclosure(inside: Ref<HTMLElement | null | undefined>[], onClose?: (reason: "escape" | "outside" | "manual") => void) {
  const open = ref(false);

  function close(reason: "escape" | "outside" | "manual" = "manual") {
    if (!open.value) return;
    open.value = false;
    onClose?.(reason);
  }
  const toggle = () => (open.value ? close() : (open.value = true));

  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.stopPropagation();
      close("escape");
    }
  };
  const onPointer = (ev: PointerEvent) => {
    const target = ev.target as Node | null;
    if (target && inside.some((r) => r.value?.contains(target))) return;
    close("outside");
  };

  const detach = () => {
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("pointerdown", onPointer, true);
  };
  watch(open, (isOpen) => {
    detach();
    if (isOpen) {
      document.addEventListener("keydown", onKey, true);
      document.addEventListener("pointerdown", onPointer, true);
    }
  });
  if (getCurrentScope()) onScopeDispose(detach);

  return { open, close, toggle };
}
