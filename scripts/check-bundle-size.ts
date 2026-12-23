import { statSync } from "node:fs";

const KILOBYTE = 1024;
const BACKEND_BUDGET_IN_KILOBYTES = 1024;
const FRONTEND_BUDGET_IN_KILOBYTES = 960;

const BUNDLE_BUDGETS_IN_BYTES: ReadonlyArray<{ path: string; budget: number }> = [
  { path: "dist/plugin_package/backend/index.js", budget: BACKEND_BUDGET_IN_KILOBYTES * KILOBYTE },
  {
    path: "dist/plugin_package/frontend/index.js",
    budget: FRONTEND_BUDGET_IN_KILOBYTES * KILOBYTE,
  },
];

function bundleSizeInBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch (error) {
    throw new Error(`Cannot read bundle ${path}: run "pnpm build" first.`, { cause: error });
  }
}

let overBudgetCount = 0;
for (const { path, budget } of BUNDLE_BUDGETS_IN_BYTES) {
  const size = bundleSizeInBytes(path);
  const verdict = size > budget ? "OVER BUDGET" : "ok";
  console.log(`${verdict}: ${path} is ${String(size)} bytes, budget ${String(budget)}`);
  if (size > budget) {
    overBudgetCount += 1;
  }
}

if (overBudgetCount > 0) {
  console.error(
    "A bundle grew past its budget. Find what pulled in the new code, or raise the budget " +
      "in scripts/check-bundle-size.ts and say why in the pull request.",
  );
  process.exit(1);
}
