import eslintComments from "@eslint-community/eslint-plugin-eslint-comments";
import eslintJs from "@eslint/js";
import vitest from "@vitest/eslint-plugin";
import prettier from "eslint-config-prettier";
import type { Linter } from "eslint";
import { defineConfig } from "eslint/config";
import importX, { createNodeResolver } from "eslint-plugin-import-x";
import sonarjs from "eslint-plugin-sonarjs";
import vue from "eslint-plugin-vue";
import globals from "globals";
import tseslint from "typescript-eslint";

import { localPlugin } from "./eslint-rules/index.ts";

const BOOLEAN_PREFIXES = ["is", "has", "can", "should", "was"];
const ALLOWED_NUMBERS = [0, 1, -1, 2];
const SHORT_NAMES = ["i", "j", "k", "x", "y"];
const MAX_COMPLEXITY = 8;
const MAX_FUNCTION_LINES = 100;
const MAX_PARAMS = 5;
const MAX_DEPTH = 4;

const PARENT_IMPORT = {
  regex: "(^|/)\\.\\./",
  message: "Import through a #subpath import or the package name (docs/adr/0016).",
};

const TEST_FILES = ["packages/*/tests/**/*.ts", "eslint-rules/*.test.ts"];

/** eslint-plugin-sonarjs types its presets loosely; fail loudly if this one stops being flat. */
function sonarjsRecommended(): Linter.Config {
  const config = sonarjs.configs?.["recommended"];
  if (config === undefined || Array.isArray(config) || Array.isArray(config.plugins)) {
    throw new Error("eslint-plugin-sonarjs no longer exports a flat `recommended` config");
  }
  return config as Linter.Config;
}

/**
 * The Vue presets set some rules to "warn". Warnings are ignored in practice
 * (docs/adr/0022), so every rule is an error.
 */
function warningsAsErrors(configs: Linter.Config[]): Linter.Config[] {
  return configs.map((config) => ({
    ...config,
    rules: Object.fromEntries(
      Object.entries(config.rules ?? {}).map(([rule, entry]) => [rule, asError(entry ?? "off")]),
    ),
  }));
}

const WARNING_LEVELS: readonly unknown[] = ["warn", 1];

function asError(entry: Linter.RuleEntry): Linter.RuleEntry {
  const [level, ...options]: unknown[] = Array.isArray(entry) ? entry : [entry];
  const severity = WARNING_LEVELS.includes(level) ? "error" : (level as Linter.RuleSeverity);
  return [severity, ...options];
}

const PROTOCOL_UNDERSCORE_NAME = "^(__esModule|__[A-Z][A-Z_]*__)$";

// docs/adr/0006-naming-conventions.md
const namingConvention: Linter.RuleEntry = [
  "error",
  { selector: "default", format: ["camelCase"], leadingUnderscore: "forbid" },
  { selector: "import", format: ["camelCase", "PascalCase"] },
  { selector: "typeLike", format: ["PascalCase"] },
  {
    selector: "interface",
    format: ["PascalCase"],
    custom: { regex: "^I[A-Z]", match: false },
  },
  { selector: "enumMember", format: ["PascalCase", "UPPER_CASE"] },
  { selector: "variable", format: ["camelCase"] },
  {
    selector: "variable",
    modifiers: ["global", "const"],
    format: ["camelCase", "UPPER_CASE"],
  },
  {
    selector: "variable",
    modifiers: ["global", "const"],
    types: ["string", "number"],
    format: ["UPPER_CASE"],
  },
  {
    selector: "variable",
    types: ["boolean"],
    format: ["PascalCase"],
    prefix: BOOLEAN_PREFIXES,
  },
  {
    selector: "variable",
    modifiers: ["global", "const"],
    types: ["boolean"],
    format: ["UPPER_CASE"],
    prefix: BOOLEAN_PREFIXES.map((prefix) => `${prefix.toUpperCase()}_`),
  },
  { selector: "variable", modifiers: ["destructured"], format: null },
  { selector: "parameter", format: ["camelCase"], leadingUnderscore: "allow" },
  {
    selector: "parameter",
    types: ["boolean"],
    format: ["PascalCase"],
    prefix: BOOLEAN_PREFIXES,
  },
  { selector: "parameter", modifiers: ["destructured"], format: null },
  {
    selector: "classProperty",
    modifiers: ["static", "readonly"],
    format: ["camelCase", "UPPER_CASE"],
  },
  {
    selector: ["objectLiteralProperty", "typeProperty", "objectLiteralMethod"],
    format: null,
    leadingUnderscore: "forbid",
    filter: { regex: PROTOCOL_UNDERSCORE_NAME, match: false },
  },
  // Names other programs fix: `__esModule` in a vi.mock factory, the replay harness's
  // `__REFLECT_*__` placeholders.
  {
    selector: ["objectLiteralProperty", "typeProperty"],
    filter: { regex: PROTOCOL_UNDERSCORE_NAME, match: true },
    format: null,
  },
];

export default defineConfig(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "eslint-rules/fixtures/**",
      "validation/**",
      "packages/backend/tests/replay/fixtures/real/**",
    ],
  },
  eslintJs.configs.recommended,
  tseslint.configs.strictTypeChecked,
  sonarjsRecommended(),
  warningsAsErrors(vue.configs["flat/recommended"]),
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
        extraFileExtensions: [".vue"],
      },
      globals: { ...globals.node },
    },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    plugins: {
      "@eslint-community/eslint-comments": eslintComments,
      "import-x": importX,
      local: localPlugin,
    },
    settings: {
      "import-x/extensions": [".ts"],
      "import-x/parsers": { "@typescript-eslint/parser": [".ts"] },
      "import-x/resolver-next": [createNodeResolver({ extensions: [".ts", ".vue"] })],
    },
    rules: {
      eqeqeq: ["error", "always"],

      // docs/adr/0012-comment-policy.md
      "@eslint-community/eslint-comments/require-description": "error",

      // docs/adr/0006-naming-conventions.md
      "@typescript-eslint/naming-convention": namingConvention,
      "id-length": ["error", { min: 3, exceptions: SHORT_NAMES, properties: "never" }],

      // docs/adr/0007-no-magic-numbers-or-strings.md
      "@typescript-eslint/no-magic-numbers": [
        "error",
        {
          ignore: ALLOWED_NUMBERS,
          ignoreArrayIndexes: true,
          ignoreEnums: true,
          ignoreReadonlyClassProperties: true,
          ignoreNumericLiteralTypes: true,
          ignoreTypeIndexes: true,
        },
      ],
      "sonarjs/no-duplicate-string": "error",
      "local/no-literal-comparison": "error",
      "@typescript-eslint/consistent-type-assertions": [
        "error",
        {
          assertionStyle: "as",
          objectLiteralTypeAssertions: "never",
          arrayLiteralTypeAssertions: "never",
        },
      ],

      // docs/adr/0015-additional-lint-rules.md
      complexity: ["error", MAX_COMPLEXITY],
      "max-lines-per-function": [
        "error",
        { max: MAX_FUNCTION_LINES, skipBlankLines: true, skipComments: true },
      ],
      "max-params": ["error", MAX_PARAMS],
      "max-depth": ["error", MAX_DEPTH],
      "@typescript-eslint/switch-exhaustiveness-check": [
        "error",
        { considerDefaultExhaustiveForUnions: true },
      ],
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/explicit-module-boundary-types": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", caughtErrors: "all", reportUsedIgnorePattern: true },
      ],
      "import-x/no-cycle": "error",

      // docs/adr/0016-subpath-imports.md
      "no-restricted-imports": ["error", { patterns: [PARENT_IMPORT] }],

      // docs/adr/0019-function-declarations.md
      "func-style": ["error", "declaration"],
      "prefer-arrow-callback": "error",
    },
  },
  {
    files: ["packages/shared/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            PARENT_IMPORT,
            {
              regex: "^(@caido/|caido:|backend$|frontend$|vue$|primevue)",
              message: "packages/shared is pure TypeScript for both sides (docs/adr/0008).",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["**/*.vue"],
    languageOptions: {
      parserOptions: { parser: tseslint.parser },
      globals: { ...globals.browser },
    },
  },
  {
    files: ["packages/frontend/src/**/*.ts"],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: TEST_FILES,
    plugins: { vitest },
    languageOptions: { globals: { ...vitest.environments.env.globals } },
    rules: {
      ...vitest.configs.recommended.rules,
      "vitest/no-focused-tests": "error",
      "vitest/no-disabled-tests": "error",
      "vitest/expect-expect": ["error", { assertFunctionNames: ["expect*"] }],
      // Property tests (docs/adr/0010) are declared with @fast-check/vitest's test.prop.
      "vitest/no-standalone-expect": ["error", { additionalTestBlockFunctions: ["test.prop"] }],
      // Test inputs are the URLs and hosts of the traffic under analysis.
      "sonarjs/no-clear-text-protocols": "off",
      "sonarjs/no-hardcoded-ip": "off",
      // A describe block is one function and spans a whole test file.
      "max-lines-per-function": "off",
      "@typescript-eslint/no-magic-numbers": "off",
      "sonarjs/no-duplicate-string": "off",
      "local/no-literal-comparison": "off",
    },
  },
  prettier,
  // After eslint-config-prettier, which turns curly off; "all" does not conflict with Prettier.
  { rules: { curly: ["error", "all"] } },
);
