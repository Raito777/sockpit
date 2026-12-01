import { defineConfig } from "vitest/config";
import { defaultClientConditions } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  plugins: [vue()],
  // @sockpit/protocol est pris dans ses sources TypeScript (condition « @sockpit/source »), sans compilation préalable.
  resolve: { conditions: ["@sockpit/source", ...defaultClientConditions] },
  // En développement, le collecteur (npm run collector, port 4700) est relayé : la page s'y branche
  // s'il tourne, sinon elle prend le faux jeu.
  server: {
    proxy: {
      "/api": "http://127.0.0.1:4700",
      "/live": { target: "ws://127.0.0.1:4700", ws: true },
    },
  },
  test: {
    environment: "happy-dom",
    include: ["test/**/*.test.ts"],
  },
});
