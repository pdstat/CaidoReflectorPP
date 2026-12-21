import { readFileSync } from "node:fs";

// The engine is pinned to a published release (docs/adr/0023). A local link to a reflector-core
// clone, for trying an unreleased change, must not be committed.

const PACKAGE = "@pdstat/reflector-core";
const ROOT_MANIFEST = "package.json";
const BACKEND_MANIFEST = "packages/backend/package.json";
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

interface Manifest {
  dependencies?: Record<string, string>;
  pnpm?: { overrides?: Record<string, string> };
}

function readManifest(path: string): Manifest {
  return JSON.parse(readFileSync(path, "utf8")) as Manifest;
}

function pinProblems(pinned: string | undefined): string[] {
  const problems: string[] = [];
  const override = readManifest(ROOT_MANIFEST).pnpm?.overrides?.[PACKAGE];
  if (override !== undefined) {
    problems.push(
      `${ROOT_MANIFEST} overrides ${PACKAGE} with "${override}": remove the override and pin ` +
        `the released version in ${BACKEND_MANIFEST}`,
    );
  }
  if (pinned === undefined || !EXACT_VERSION.test(pinned)) {
    problems.push(
      `${BACKEND_MANIFEST} must depend on ${PACKAGE} at an exact published version, ` +
        `such as "0.1.0", not "${String(pinned)}"`,
    );
  }
  return problems;
}

const PINNED = readManifest(BACKEND_MANIFEST).dependencies?.[PACKAGE];
const PROBLEMS = pinProblems(PINNED);
if (PROBLEMS.length > 0) {
  console.error(PROBLEMS.join("\n"));
  process.exit(1);
}
console.log(`ok: ${PACKAGE} is pinned at ${String(PINNED)}`);
