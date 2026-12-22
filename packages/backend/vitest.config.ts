import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // The engine's checks of every REFLECTOR_DATA block a test builds (docs/adr/0011).
    setupFiles: ["@pdstat/reflector-core/testing/setup"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary"],
      // docs/adr/0020: thresholds sit at measured coverage, rounded down, and rise with it.
      thresholds: {
        autoUpdate: (measured: number): number => Math.floor(measured),
        statements: 74,
        branches: 63,
        functions: 73,
        lines: 74,
      },
    },
  },
});
