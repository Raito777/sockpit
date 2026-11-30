import { defineConfig } from "vitest/config";
import { defaultClientConditions } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  plugins: [vue()],
  // @sockpit/protocol est pris dans ses sources TypeScript (condition « source »), sans compilation préalable.
  resolve: { conditions: ["source", ...defaultClientConditions] },
  test: {
    environment: "happy-dom",
    include: ["test/**/*.test.ts"],
  },
});
