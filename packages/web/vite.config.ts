import { defineConfig } from "vitest/config";
import { defaultClientConditions } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  plugins: [vue()],
  // @sockpit/protocol is taken from its TypeScript sources ("@sockpit/source" condition), without building first.
  resolve: { conditions: ["@sockpit/source", ...defaultClientConditions] },
  // In development, the collector (npm run collector, port 4700) is proxied: the page connects to it
  // if it runs, otherwise it uses the fake game.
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
