import { runFixture, type ReplayFixture, type EscapeSpec, required } from "./replayHarness.js";
import { gadgetFor } from "#analysis/gadgets";

// Script strings that feed an AngularJS expression evaluator ($parse, $eval, ...), end-to-end.
// The server strips quotes, backslashes and angle brackets, so neither the string nor the
// script can be broken out of: only the evaluator makes the reflection exploitable.
function fixture(name: string, script: string, escape: EscapeSpec): ReplayFixture {
  const template = `<html><body ng-app=app><script>${script}</script></body></html>`;
  return {
    name,
    request: { query: "q=refval123", host: `${name}.angular.example.com`, path: "/" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  };
}

async function finding(replay: ReplayFixture) {
  const { body } = await runFixture(replay);
  return body.find((param) => param.name === "q");
}

const NO_QUOTES: EscapeSpec = { custom: (value) => value.replace(/['"\\<>]/g, "") };
const NO_QUOTES_OR_PARENS: EscapeSpec = { custom: (value) => value.replace(/['"\\<>()]/g, "") };
const NO_EXPRESSION_CHARS: EscapeSpec = { custom: (value) => value.replace(/['"\\<>().[\]]/g, "") };

const PARSE_HOP = [
  "angular.module('app', []).controller('c', function($scope, $parse) {",
  "  $scope.query = {};",
  "  var key = '__REFLECT__';",
  "  $scope.query[key] = 'val';",
  "  $scope.value = $parse(key)($scope.query);",
  "});",
].join("\n");

describe("AngularJS expression sinks", () => {
  test("a string fed to $parse through a variable is high", async () => {
    const found = required(await finding(fixture("parse-hop", PARSE_HOP, NO_QUOTES)));
    expect(found.confirmed).toBe(true);
    expect(found.context).toBe("Script String into Code Sink ($parse)");
    expect(found.severity).toBe("high");
    expect(found.aggressive).toEqual(expect.arrayContaining(["(", ")", "."]));
  });

  test("a string passed straight to $scope.$eval is high", async () => {
    const script = "function C($scope) { $scope.$eval('__REFLECT__'); }";
    const found = required(await finding(fixture("eval-direct", script, NO_QUOTES)));
    expect(found.context).toBe("Script String into Code Sink ($scope.$eval)");
    expect(found.severity).toBe("high");
  });

  test("without parens, property access alone makes $parse medium", async () => {
    const found = required(await finding(fixture("parse-noparen", PARSE_HOP, NO_QUOTES_OR_PARENS)));
    expect(found.context).toBe("Script String into Code Sink ($parse)");
    expect(found.severity).toBe("medium");
  });

  test("with no call or access char, $parse is a low sink-fed-string gadget", async () => {
    const found = required(await finding(fixture("parse-inert", PARSE_HOP, NO_EXPRESSION_CHARS)));
    expect(found.context).toBe("Script String into Code Sink ($parse)");
    expect(found.severity).toBe("low");
    expect(gadgetFor(found)).toBe("sink-fed-string");
  });

  test("with only the value's data position, no sink is reported", async () => {
    const script = PARSE_HOP.replace("'__REFLECT__'", "'k'").replace("'val'", "'__REFLECT__'");
    const found = required(await finding(fixture("parse-value", script, NO_QUOTES)));
    expect(found.context).not.toMatch(/Sink/);
    expect(found.severity).toBe("low");
    expect(gadgetFor(found)).toBeUndefined();
  });
});
