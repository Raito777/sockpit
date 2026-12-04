import { createApp, type Component } from "vue";
import "./style.css";

// `?ui`: catalogue of the design system instead of the page (loaded only then).
const root: Promise<Component> = new URLSearchParams(location.search).has("ui")
  ? import("./ui/catalog/UiCatalog.vue").then((m) => m.default)
  : import("./App.vue").then((m) => m.default);

// Online demo (`--mode demo`): recordings from static files, no collector. The branch, and the
// demo code it loads, are left out of the normal build.
const props: Promise<Record<string, unknown>> =
  import.meta.env.MODE === "demo" ? import("./demo/setup.js").then((m) => ({ demo: m.demoSetup() })) : Promise.resolve({});

void Promise.all([root, props]).then(([c, p]) => createApp(c, p).mount("#app"));
