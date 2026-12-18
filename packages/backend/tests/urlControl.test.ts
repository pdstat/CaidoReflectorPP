import {
  collapseSlashes,
  hostPositionIn,
  parseUrlControlLabel,
  urlControlLabel,
  urlControlPosition,
  urlControlSeverity,
} from "#analysis/urlControl";
import { gadgetFor } from "#analysis/gadgets";
import { toCanonical, prettyPrintContext } from "#analysis/contextMap";
import type { UrlSink } from "#core/types";

const MARK = "mk7ab9cd";
const PROBE = `//${MARK}.invalid/?`;

describe("urlControlPosition", () => {
  test.each([
    ["value starts the URL", PROBE, "host"],
    ["host position", `https://${PROBE}/app.js`, "host"],
    ["subdomain position, / survives", `https://${PROBE}.cdn.example.com/x`, "host"],
    ["leading space and tab are ignored like a browser", ` \t${PROBE}`, "host"],
    [
      "subdomain position, / encoded",
      `https://%2F%2F${MARK}.invalid%2F%3F.cdn.example.com/x`,
      "subdomain",
    ],
    ["path on a fixed host", `https://cdn.example.com/js/${PROBE}`, "path"],
    ["same-origin path", `/static/${PROBE}`, "path"],
    ["slashes stripped: a relative path", `${MARK}.invalid/?`, "path"],
    ["query", `/app.js?v=${PROBE}`, undefined],
    ["fragment", `/page#${PROBE}`, undefined],
  ])("%s", (_name, url, expected) => {
    expect(urlControlPosition(url, MARK)).toBe(expected);
  });

  test("the marker host matches case-insensitively", () => {
    expect(urlControlPosition(`//${MARK.toUpperCase()}.INVALID/`, MARK)).toBe("host");
  });
});

describe("collapseSlashes", () => {
  test.each([
    ["////h.invalid/?/app.js", "//h.invalid/?/app.js"],
    [" https:\\\\/h/x", " https://h/x"],
    ["//h/x", "//h/x"],
    ["/a//b", "/a//b"],
    ["ftp:////h/", "ftp:////h/"],
  ])("%j → %j", (url, expected) => {
    expect(collapseSlashes(url)).toBe(expected);
  });
});

describe("hostPositionIn", () => {
  test.each([
    ["//VAL/app.js", "host"],
    ["https://VAL", "host"],
    ["https://VAL:8443/x", "host"],
    ["\\\\VAL?x", "host"],
    ["HTTPS:///VAL#x", "host"],
    ["https://VAL.cdn.example/x", "subdomain"],
    ["https://cdn-VAL.example/x", "subdomain"],
    ["https://user@VAL/x", "host"],
    ["https://VAL@cdn.example/x", undefined],
    ["https://cdn.example/VAL", undefined],
    ["https://cdn.example?VAL", undefined],
    ["VAL/x", undefined],
    ["javascript://VAL/%0aalert(1)", undefined],
    ["/VAL/x", undefined],
    ["https://a VAL/x", undefined],
    ["https://VAL b/x", undefined],
  ])("%s → %s", (url, expected) => {
    expect(hostPositionIn(url, "VAL")).toBe(expected);
  });
});

describe("URL control labels and severity", () => {
  const sinks: UrlSink[] = [
    "script",
    "base-script",
    "base",
    "stylesheet",
    "form-sensitive",
    "form",
    "meta-refresh",
    "frame",
    "link",
    "media",
  ];

  test.each(sinks)("label for %s round-trips and is a urlControl context", (sink) => {
    for (const position of ["host", "subdomain", "path"] as const) {
      const label = urlControlLabel(position, sink);
      expect(parseUrlControlLabel(label)).toEqual({ position, sink });
      expect(toCanonical(label)).toBe("urlControl");
      expect(prettyPrintContext(label)).toBe(label);
    }
  });

  test.each([
    ["script", "critical", "high"],
    ["base-script", "critical", "high"],
    ["base", "high", "medium"],
    ["stylesheet", "high", "medium"],
    ["form-sensitive", "high", "medium"],
    ["form", "medium", "low"],
    ["meta-refresh", "high", "medium"],
    ["frame", "medium", "low"],
    ["link", "medium", "low"],
    ["media", "low", "low"],
  ] as const)("%s: host %s, subdomain/path %s", (sink, host, lower) => {
    expect(urlControlSeverity(urlControlLabel("host", sink))).toBe(host);
    expect(urlControlSeverity(urlControlLabel("subdomain", sink))).toBe(lower);
    expect(urlControlSeverity(urlControlLabel("path", sink))).toBe(lower);
  });

  test("an unknown sink text is not a URL control label", () => {
    expect(parseUrlControlLabel("URL Host Control (teapot)")).toBeUndefined();
    expect(urlControlSeverity("URL Host Control (teapot)")).toBe("low");
  });
});

describe("external-resource-host gadget", () => {
  function expected(context: string, severity: "low" | "medium") {
    return {
      name: "q",
      matches: [] satisfies Array<[number, number]>,
      context,
      confirmed: true,
      severity,
    };
  }

  test("host control of a media URL is a gadget", () => {
    expect(gadgetFor(expected(urlControlLabel("host", "media"), "low"))).toBe(
      "external-resource-host",
    );
  });

  test("a media path or another sink is not", () => {
    expect(gadgetFor(expected(urlControlLabel("path", "media"), "low"))).toBeUndefined();
    expect(gadgetFor(expected(urlControlLabel("host", "link"), "medium"))).toBeUndefined();
  });
});
