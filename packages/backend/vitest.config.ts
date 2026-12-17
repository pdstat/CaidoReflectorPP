import { defineConfig } from "vitest/config";

const REAL_TRAFFIC_FIXTURES = "tests/replay/fixtures/real/**/*.test.ts";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    setupFiles: ["tests/contracts/setup.ts", "tests/fastCheckSetup.ts"],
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
