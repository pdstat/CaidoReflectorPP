import type { ESLint, Rule } from "eslint";

import { noLiteralComparison } from "./no-literal-comparison.ts";

export const localPlugin: ESLint.Plugin = {
  meta: { name: "local" },
  rules: {
    // typescript-eslint types a rule's context more strictly than ESLint does; at runtime the
    // two describe the same rule object.
    "no-literal-comparison": noLiteralComparison as unknown as Rule.RuleModule,
  },
};
