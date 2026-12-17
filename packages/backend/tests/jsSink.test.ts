import {
  decodeJsString,
  jsSinkAt,
  jsSinkLabel,
  jsSinkSeverity,
  literalAround,
  tokenizeJs,
} from "../src/analysis/jsSink.js";
import { toCanonical, prettyPrintContext } from "../src/analysis/contextMap.js";

const V = "MRK";
const at = (script: string) => jsSinkAt(script, script.indexOf(V));

describe("jsSinkAt: direct sinks", () => {
  test.each([
    [`el.innerHTML = "${V}";`, "html", "innerHTML", true],
    [`el.innerHTML += "<b>" + "${V}";`, "html", "innerHTML", false],
    [`document.getElementById('r').outerHTML = 'x ${V}';`, "html", "outerHTML", false],
    [`document.write("<p>${V}</p>");`, "html", "document.write", false],
    [`$('#out').html("${V}");`, "html", "$.html", true],
    [`$("${V}");`, "html", "$", true],
    [`el.insertAdjacentHTML("beforeend", "${V}");`, "html", "insertAdjacentHTML", true],
    [`eval("${V}");`, "code", "eval", true],
    [`setTimeout("go()" + "${V}", 10);`, "code", "setTimeout", false],
    [`new Function("${V}")();`, "code", "Function", true],
    [`location = "${V}";`, "url", "location", true],
    [`window.location.href = "${V}";`, "url", "window.location.href", true],
    [`location.assign("/next?u=${V}");`, "url", "location.assign", false],
    [`window.open("${V}");`, "url", "window.open", true],
    [`img.src = "${V}";`, "url", "img.src", true],
    [`$parse("${V}")($scope);`, "code", "$parse", true],
    [`$scope.$eval("${V}");`, "code", "$scope.$eval", true],
    [`$scope.$evalAsync("${V}");`, "code", "$scope.$evalAsync", true],
    [`$rootScope.$apply("${V}");`, "code", "$rootScope.$apply", true],
    [`$scope.$watch("${V}", function () {});`, "code", "$scope.$watch", true],
    [`$interpolate("Hi ${V}")($scope);`, "code", "$interpolate", false],
    [`$compile("<p>${V}</p>")($scope);`, "html", "$compile", false],
  ])("%s", (script, kind, name, atStart) => {
    expect(at(script)).toEqual({ kind, name, atStart });
  });

  test("a value inside a quoted string of eval'd code carries that quote", () => {
    expect(at(`setTimeout("search('${V}')", 1);`)).toMatchObject({ kind: "code", quote: "'" });
    expect(at(`eval("f(\\"${V}\\")");`)).toMatchObject({ kind: "code", quote: '"' });
    expect(at(`eval("f('a') + ${V}");`)).toEqual({ kind: "code", name: "eval", atStart: false });
  });

  test("a value inside a quoted attribute of innerHTML markup carries that quote", () => {
    expect(at(`d.innerHTML = "<a href='/u/${V}'>x</a>";`)).toMatchObject({
      kind: "html",
      quote: "'",
    });
    expect(at(`d.innerHTML = '<img alt="a" src=\\x22/i/${V}\\x22>';`)).toMatchObject({
      kind: "html",
      quote: '"',
    });
  });

  test.each([
    [`d.innerHTML = "<p>it's ${V}</p>";`],
    [`d.innerHTML = "<a title='x'>${V}</a>";`],
    [`d.innerHTML = "<a href=/u/${V}>";`],
    [`d.innerHTML = "<a data-x='1' b=${V}>";`],
    [`d.innerHTML = "a = '${V}";`],
  ])("no attribute quote is open before the value: %s", (script) => {
    expect(at(script)?.quote).toBeUndefined();
  });
});

describe("jsSinkAt: one hop", () => {
  test("a variable later written to innerHTML", () => {
    expect(at(`var q = "${V}";\nfunction f(){ document.body.innerHTML = "<h1>" + q; }`)).toEqual({
      kind: "html",
      name: "innerHTML",
      atStart: false,
    });
  });

  test("a property later used as a navigation target keeps atStart", () => {
    expect(at(`cfg.next = "${V}"; location.href = cfg.next;`)).toEqual({
      kind: "url",
      name: "location.href",
      atStart: true,
    });
  });

  test("a param name fed to $parse through a variable (AngularJS sandbox lab shape)", () => {
    const script = [
      "angular.module('labApp', []).controller('vulnCtrl',function($scope, $parse) {",
      "  $scope.query = {};",
      `  var key = '${V}';`,
      "  $scope.query[key] = 'val';",
      "  $scope.value = $parse(key)($scope.query);",
      "  var key = 'search';",
      "  $scope.query[key] = 'hello';",
      "  $scope.value = $parse(key)($scope.query);",
      "});",
    ].join("\n");
    expect(at(script)).toEqual({ kind: "code", name: "$parse", atStart: true });
  });

  test("a const passed to jQuery append", () => {
    expect(at(`const msg = 'Hi ${V}'; $(".box").append(msg);`)).toMatchObject({
      kind: "html",
      name: "$.append",
    });
  });
});

describe("jsSinkAt: no sink", () => {
  test.each([
    [`var q = "${V}"; console.log(q);`],
    [`var q = "${V}"; q = "other"; el.innerHTML = q.length ? "" : "";`],
    [`track({ term: "${V}" });`],
    [`if (x === "${V}") go();`],
    [`// el.innerHTML = "${V}"`],
    [`params.append("${V}", 1);`],
    [`var key = 'k'; $scope.query[key] = '${V}'; $scope.value = $parse(key)($scope.query);`],
    [`$scope.$watch(expr, "${V}");`],
  ])("%s", (script) => {
    expect(at(script)).toBeUndefined();
  });
});

describe("tokenizeJs", () => {
  test("strings keep escaped quotes, comments are skipped", () => {
    const toks = tokenizeJs(`a = "x\\"y"; /* c */ b // d\n+= 'z'`).map((t) => t.text);
    expect(toks).toEqual(["a", "=", '"x\\"y"', ";", "b", "+=", "'z'"]);
  });
});

describe("literalAround", () => {
  test("gives the source text before the value and the whole literal", () => {
    const script = `go("ab\\x3c${V}cd");`;
    expect(literalAround(script, script.indexOf(V))).toEqual({
      before: "ab\\x3c",
      whole: `ab\\x3c${V}cd`,
    });
  });

  test("an unterminated literal runs to the end of the script", () => {
    const script = `go("ab${V}`;
    expect(literalAround(script, script.indexOf(V))?.whole).toBe(`ab${V}`);
  });

  test("outside a string there is no literal", () => {
    expect(literalAround(`go(${V})`, 3)).toBeUndefined();
  });
});

describe("decodeJsString", () => {
  test.each([
    ["\\x3cb\\x3e", "<b>"],
    ["\\u003c", "<"],
    ["\\u{3c}", "<"],
    ["\\74", "<"],
    ["\\'\\\"", `'"`],
    ["a\\nb", "a\nb"],
    ["line\\\ncont", "linecont"],
    ["a\\u{110000}b", "a\\u{110000}b"],
  ])("%s", (raw, value) => {
    expect(decodeJsString(raw)).toBe(value);
  });
});

describe("labels and severity", () => {
  const html = jsSinkLabel({ kind: "html", name: "innerHTML", atStart: false });
  const code = jsSinkLabel({ kind: "code", name: "setTimeout", atStart: false, quote: "'" });
  const url = jsSinkLabel({ kind: "url", name: "location", atStart: true });
  const host = jsSinkLabel({ kind: "url", name: "location", atStart: true }, { host: true });

  test("labels are a jsSink context and print as written", () => {
    expect(html).toBe("Script String into HTML Sink (innerHTML)");
    expect(code).toBe("Script String into Code Sink (setTimeout, quoted)");
    expect(host).toBe("Script String into URL Sink, host (location)");
    for (const l of [html, code, url, host]) {
      expect(toCanonical(l)).toBe("jsSink");
      expect(prettyPrintContext(l)).toBe(l);
    }
  });

  test.each([
    [html, ["\\x3c"], "critical"],
    [html, ["<"], "critical"],
    [html, ["\\u{3c}"], "critical"],
    [html, ["\\X3C"], "low"],
    [html, ["&lt;"], "low"],
    [html, [], "low"],
    ["Script String into HTML Sink (innerHTML, quoted)", ["'"], "high"],
    ["Script String into HTML Sink (innerHTML, quoted)", ["\\x27"], "high"],
    ["Script String into HTML Sink (innerHTML, quoted)", ["\\x3c"], "critical"],
    ["Script String into HTML Sink (innerHTML, quoted)", [], "low"],
    [html, ["'"], "low"],
    [code, ["\\x27", "("], "critical"],
    [code, ["\\x27"], "low"],
    [code, ["("], "low"],
    ["Script String into Code Sink (eval)", ["("], "critical"],
    ["Script String into Code Sink (eval)", ["`"], "critical"],
    ["Script String into Code Sink (eval)", [], "low"],
    [url, ["java\tscript:"], "critical"],
    [url, [], "low"],
    [host, ["//"], "high"],
    ["Script String into URL Sink, host (window.location.href)", ["//"], "high"],
    ["Script String into URL Sink, host (location.replace)", ["//"], "high"],
    ["Script String into URL Sink, host (window.open)", ["//"], "medium"],
    ["Script String into URL Sink, host (link.href)", ["//"], "medium"],
    ["Script String into Code Sink ($parse)", ["(", ")", "."], "high"],
    ["Script String into Code Sink ($parse)", ["(", ")", "[", "]"], "high"],
    ["Script String into Code Sink ($parse)", ["\\x28", "\\x29", "\\x2e"], "high"],
    ["Script String into Code Sink ($scope.$eval)", ["(", ")"], "medium"],
    ["Script String into Code Sink ($parse)", ["."], "medium"],
    ["Script String into Code Sink ($parse)", ["(", "["], "low"],
    ["Script String into Code Sink ($parse)", [], "low"],
    ["Script String into Code Sink ($parse, quoted)", ["(", ")", "."], "low"],
    ["Script String into Code Sink ($parse, quoted)", ["'", "(", ")", "."], "high"],
    ["Script String into Code Sink ($interpolate)", ["(", ")", "."], "low"],
    ["Script String into Code Sink ($interpolate)", ["{", "}", "(", ")", "."], "high"],
    ["Script String into HTML Sink ($compile)", ["<"], "critical"],
  ])("%s with %j is %s", (label, chars, severity) => {
    expect(jsSinkSeverity(label, chars)).toBe(severity);
  });
});
