import type { KnipConfig } from "knip";

// docs/adr/0015-additional-lint-rules.md: unused files, exports and dependencies fail CI.
const CONFIG: KnipConfig = {
  // A type stays exported while an exported signature in its file uses it.
  ignoreExportsUsedInFile: { interface: true, type: true },
  workspaces: {
    ".": {
      entry: ["caido.config.ts"],
      ignore: ["eslint-rules/fixtures/**"],
      // param-repeater's scripts/reflector-parity/generate.sh runs this checkout's esbuild.
      ignoreDependencies: ["esbuild"],
    },
    "packages/backend": {
      // caido:plugin and caido:utils are modules Caido's backend runtime provides.
      ignoreDependencies: ["caido"],
    },
  },
};

export default CONFIG;
