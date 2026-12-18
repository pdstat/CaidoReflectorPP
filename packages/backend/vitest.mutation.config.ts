import { defineConfig } from "vitest/config";

// docs/adr/0009: Stryker runs the committed unit tests only, never the real-traffic fixtures.
// Instrumented code runs several times slower, so tests get longer than the default 5 s.
const INSTRUMENTED_TEST_TIMEOUT_MS = 60_000;

export default defineConfig({
  test: {
    testTimeout: INSTRUMENTED_TEST_TIMEOUT_MS,
    globals: true,
    environment: "node",
    setupFiles: ["tests/contracts/setup.ts", "tests/fastCheckSetup.ts"],
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/replay/fixtures/real/**"],
  },
});
