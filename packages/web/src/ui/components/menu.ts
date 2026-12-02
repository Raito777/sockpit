import type { InjectionKey } from "vue";

/** Given by SpMenu to its items: an item closes the menu once chosen. */
export interface MenuContext {
  close: () => void;
}

export const MENU: InjectionKey<MenuContext> = Symbol("sp-menu");
