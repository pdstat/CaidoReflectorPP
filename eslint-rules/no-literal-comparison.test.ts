import path from "node:path";

import { RuleTester } from "@typescript-eslint/rule-tester";
import { afterAll, describe, it } from "vitest";

import { noLiteralComparison } from "./no-literal-comparison.ts";

RuleTester.afterAll = afterAll;
RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const ruleTester = new RuleTester({
  languageOptions: {
    parserOptions: {
      project: "./tsconfig.json",
      tsconfigRootDir: path.join(import.meta.dirname, "fixtures"),
    },
  },
});

const error = [{ messageId: "literalComparison" as const }];

ruleTester.run("no-literal-comparison", noLiteralComparison, {
  valid: [
    'declare const mode: "a" | "b"; if (mode === "a") {}',
    'declare const mode: "a" | "b" | undefined; if ("b" !== mode) {}',
    'declare const value: unknown; if (typeof value === "string") {}',
    'declare const mode: "a" | "b"; switch (mode) { case "a": break; }',
    'declare const modes: readonly ("a" | "b")[]; modes.includes("a");',
    'declare const modes: Set<"a" | "b">; modes.has("b");',
    'declare const lookup: Map<"a" | "b", number>; lookup.has("a");',
    "declare const text: string; declare const needle: string; text.includes(needle);",
    'declare const text: string; if (text === NAME) {} const NAME = "x";',
    'declare const text: string; text.indexOf("x");',
    'declare const params: URLSearchParams; params.has("q");',
    'if ("a" === "a") {}',
  ],
  invalid: [
    { code: 'declare const text: string; if (text === "a") {}', errors: error },
    { code: 'declare const text: string; if ("a" !== text) {}', errors: error },
    { code: 'declare const text: string; if (text == "a") {}', errors: error },
    { code: "declare const text: string; if (text === `a`) {}", errors: error },
    { code: 'declare const mode: "a" | string; if (mode === "a") {}', errors: error },
    { code: 'declare const text: string; switch (text) { case "a": break; }', errors: error },
    { code: 'declare const text: string; text.includes("<");', errors: error },
    { code: 'declare const text: string; text.startsWith("<");', errors: error },
    { code: 'declare const text: string; text.endsWith(">");', errors: error },
    { code: 'declare const names: string[]; names.includes("a");', errors: error },
    { code: 'declare const names: ReadonlySet<string>; names.has("a");', errors: error },
    { code: 'declare const lookup: Map<string, number>; lookup.has("a");', errors: error },
  ],
});
