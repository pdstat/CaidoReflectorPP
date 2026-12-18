import {
  decodeJsString,
  jsSinkAt,
  jsSinkLabel,
  jsSinkSeverity,
  literalAround,
  tokenizeJs,
} from "#analysis/jsSink";
import { toCanonical, prettyPrintContext } from "#analysis/contextMap";

const MARKER = "MRK";
function sinkAt(script: string) {
  return jsSinkAt(script, script.indexOf(MARKER));
}

describe("jsSinkAt: direct sinks", () => {
  test.each([
    [`el.innerHTML = "${MARKER}";`, "html", "innerHTML", true],
    [`el.innerHTML += "<b>" + "${MARKER}";`, "html", "innerHTML", false],
    [`document.getElementById('r').outerHTML = 'x ${MARKER}';`, "html", "outerHTML", false],
    [`document.write("<p>${MARKER}</p>");`, "html", "document.write", false],
    [`$('#out').html("${MARKER}");`, "html", "$.html", true],
    [`$("${MARKER}");`, "html", "$", true],
    [`el.insertAdjacentHTML("beforeend", "${MARKER}");`, "html", "insertAdjacentHTML", true],
    [`eval("${MARKER}");`, "code", "eval", true],
    [`setTimeout("go()" + "${MARKER}", 10);`, "code", "setTimeout", false],
    [`new Function("${MARKER}")();`, "code", "Function", true],
    [`location = "${MARKER}";`, "url", "location", true],
    [`window.location.href = "${MARKER}";`, "url", "window.location.href", true],
    [`location.assign("/next?u=${MARKER}");`, "url", "location.assign", false],
    [`window.open("${MARKER}");`, "url", "window.open", true],
    [`img.src = "${MARKER}";`, "url", "img.src", true],
    [`$parse("${MARKER}")($scope);`, "code", "$parse", true],
    [`$scope.$eval("${MARKER}");`, "code", "$scope.$eval", true],
    [`$scope.$evalAsync("${MARKER}");`, "code", "$scope.$evalAsync", true],
    [`$rootScope.$apply("${MARKER}");`, "code", "$rootScope.$apply", true],
    [`$scope.$watch("${MARKER}", function () {});`, "code", "$scope.$watch", true],
    [`$interpolate("Hi ${MARKER}")($scope);`, "code", "$interpolate", false],
    [`$compile("<p>${MARKER}</p>")($scope);`, "html", "$compile", false],
  ])("%s", (script, kind, name, isAtStart) => {
    expect(sinkAt(script)).toEqual({ kind, name, atStart: isAtStart });
  });

  test("a value inside a quoted string of eval'd code carries that quote", () => {
    expect(sinkAt(`setTimeout("search('${MARKER}')", 1);`)).toMatchObject({
      kind: "code",
      quote: "'",
    });
    expect(sinkAt(`eval("f(\\"${MARKER}\\")");`)).toMatchObject({ kind: "code", quote: '"' });
    expect(sinkAt(`eval("f('a') + ${MARKER}");`)).toEqual({
      kind: "code",
      name: "eval",
      atStart: false,
    });
  });

  test("a value inside a quoted attribute of innerHTML markup carries that quote", () => {
    expect(sinkAt(`d.innerHTML = "<a href='/u/${MARKER}'>x</a>";`)).toMatchObject({
      kind: "html",
      quote: "'",
    });
    expect(sinkAt(`d.innerHTML = '<img alt="a" src=\\x22/i/${MARKER}\\x22>';`)).toMatchObject({
      kind: "html",
      quote: '"',
    });
  });

  test.each([
    [`d.innerHTML = "<p>it's ${MARKER}</p>";`],
    [`d.innerHTML = "<a title='x'>${MARKER}</a>";`],
    [`d.innerHTML = "<a href=/u/${MARKER}>";`],
    [`d.innerHTML = "<a data-x='1' b=${MARKER}>";`],
    [`d.innerHTML = "a = '${MARKER}";`],
  ])("no attribute quote is open before the value: %s", (script) => {
    expect(sinkAt(script)?.quote).toBeUndefined();
  });
});

describe("jsSinkAt: one hop", () => {
  test("a variable later written to innerHTML", () => {
    expect(
      sinkAt(`var q = "${MARKER}";\nfunction f(){ document.body.innerHTML = "<h1>" + q; }`),
    ).toEqual({
      kind: "html",
      name: "innerHTML",
      atStart: false,
    });
  });

  test("a property later used as a navigation target keeps atStart", () => {
    expect(sinkAt(`cfg.next = "${MARKER}"; location.href = cfg.next;`)).toEqual({
      kind: "url",
      name: "location.href",
      atStart: true,
    });
  });

  test("a param name fed to $parse through a variable (AngularJS sandbox lab shape)", () => {
    const script = [
      "angular.module('labApp', []).controller('vulnCtrl',function($scope, $parse) {",
      "  $scope.query = {};",
      `  var key = '${MARKER}';`,
      "  $scope.query[key] = 'val';",
      "  $scope.value = $parse(key)($scope.query);",
      "  var key = 'search';",
      "  $scope.query[key] = 'hello';",
      "  $scope.value = $parse(key)($scope.query);",
      "});",
    ].join("\n");
    expect(sinkAt(script)).toEqual({ kind: "code", name: "$parse", atStart: true });
  });

  test("a const passed to jQuery append", () => {
    expect(sinkAt(`const msg = 'Hi ${MARKER}'; $(".box").append(msg);`)).toMatchObject({
      kind: "html",
      name: "$.append",
    });
  });
});

describe("jsSinkAt: no sink", () => {
  test.each([
    [`var q = "${MARKER}"; console.log(q);`],
    [`var q = "${MARKER}"; q = "other"; el.innerHTML = q.length ? "" : "";`],
    [`track({ term: "${MARKER}" });`],
    [`if (x === "${MARKER}") go();`],
    [`// el.innerHTML = "${MARKER}"`],
    [`params.append("${MARKER}", 1);`],
    [`var key = 'k'; $scope.query[key] = '${MARKER}'; $scope.value = $parse(key)($scope.query);`],
    [`$scope.$watch(expr, "${MARKER}");`],
  ])("%s", (script) => {
    expect(sinkAt(script)).toBeUndefined();
  });
});

describe("tokenizeJs", () => {
  test("strings keep escaped quotes, comments are skipped", () => {
    const toks = tokenizeJs(`a = "x\\"y"; /* c */ b // d\n+= 'z'`).map((tok) => tok.text);
    expect(toks).toEqual(["a", "=", '"x\\"y"', ";", "b", "+=", "'z'"]);
  });
});

describe("literalAround", () => {
  test("gives the source text before the value and the whole literal", () => {
    const script = `go("ab\\x3c${MARKER}cd");`;
    expect(literalAround(script, script.indexOf(MARKER))).toEqual({
      before: "ab\\x3c",
      whole: `ab\\x3c${MARKER}cd`,
    });
  });

  test("an unterminated literal runs to the end of the script", () => {
    const script = `go("ab${MARKER}`;
    expect(literalAround(script, script.indexOf(MARKER))?.whole).toBe(`ab${MARKER}`);
  });

  test("outside a string there is no literal", () => {
    expect(literalAround(`go(${MARKER})`, 3)).toBeUndefined();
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
    for (const label of [html, code, url, host]) {
      expect(toCanonical(label)).toBe("jsSink");
      expect(prettyPrintContext(label)).toBe(label);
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
