import { createApp, type Component } from "vue";
import "./style.css";

// `?ui`: catalogue of the design system instead of the page (loaded only then).
const root: Promise<Component> = new URLSearchParams(location.search).has("ui")
  ? import("./ui/catalog/UiCatalog.vue").then((m) => m.default)
  : import("./App.vue").then((m) => m.default);

void root.then((c) => createApp(c).mount("#app"));
