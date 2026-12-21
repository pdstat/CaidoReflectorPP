import { defineConfig } from "vitest/config";

const REAL_TRAFFIC_FIXTURES = "tests/replay/fixtures/real/**/*.test.ts";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    // The engine's checks of every REFLECTOR_DATA block a test builds (docs/adr/0011).
    setupFiles: ["../core/tests/contracts/setup.ts", "../core/tests/fastCheckSetup.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary"],
      // docs/adr/0020: thresholds sit at measured coverage, rounded down, and rise with it.
      thresholds: {
        autoUpdate: (measured: number): number => Math.floor(measured),
        statements: 73,
        branches: 62,
        functions: 72,
        lines: 73,
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/**/*.test.ts"],
          exclude: [REAL_TRAFFIC_FIXTURES],
        },
      },
      {
        extends: true,
        test: {
          name: "real",
          include: [REAL_TRAFFIC_FIXTURES],
        },
      },
    ],
  },
});
