import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@shared": resolve(import.meta.dirname, "packages/shared") },
  },
  test: {
    include: [
      "apps/web/**/*.test.ts",
      "packages/shared/**/*.test.ts",
      "scripts/**/*.test.ts",
    ],
  },
});
