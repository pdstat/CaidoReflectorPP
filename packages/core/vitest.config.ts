import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    setupFiles: ["tests/contracts/setup.ts", "tests/fastCheckSetup.ts"],
    include: ["tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary"],
      // docs/adr/0020: thresholds sit at measured coverage, rounded down, and rise with it.
      thresholds: {
        autoUpdate: (measured: number): number => Math.floor(measured),
        statements: 95,
        branches: 89,
        functions: 98,
        lines: 95,
      },
    },
  },
});
