import type { AnalyzedReflectedParameter } from "#core/types";
import { configStore } from "#stores/configStore";
import { runFixture, type EscapeSpec } from "./replay/replayHarness.js";
import { engineStateStore } from "#stores/engineStateStore";
import { generateReport } from "#analysis/reporting";
function firstVia(
  finding: AnalyzedReflectedParameter | undefined,
  char: string,
): string | undefined {
  return finding?.variants?.[char]?.[0]?.via;
}

function page(inner: string) {
  return `<html><head><meta charset="utf-8"></head><body>${inner}</body></html>`;
}

function found(
  name: string,
  template: string,
  escape: EscapeSpec,
  probeBody?: (v: string) => string | undefined,
) {
  return runFixture({
    name,
    request: { host: `${name}.catalogue.example.com`, path: "/p", query: "q=refval123" },
    baseline: {
      code: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
      body: template.replace(/__REFLECT__/g, "refval123"),
    },
    ...(probeBody ? { probeBody } : {}),
    reflection: { source: "URL", param: "q", bodyTemplate: template, escape },
  }).then((result) => result.body.find((param) => param.confirmed));
}

function strip(pattern: RegExp): EscapeSpec {
  return { custom: (value) => value.replace(pattern, "") };
}
function decodeEntities(value: string) {
  return value.replace(/&#(\d+);/g, (_match, code) => String.fromCharCode(+code));
}

beforeEach(() => {
  configStore.set("extendedProbes", true);
});

describe("every probed char that did not arrive live is tried in every form", () => {
  test("a javascript: URL string with its quotes stripped is broken by %27 (sent as %2527)", async () => {
    const finding = await found(
      "jsurlpct",
      page(`<a href="javascript:show('__REFLECT__')">x</a>`),
      strip(/['\\<>"&]/g),
    );
    expect(finding).toMatchObject({ severity: "critical" });
    expect(finding?.aggressive).toContain("'");
    expect(firstVia(finding, "'")).toBe("double-url");
  });

  test("a javascript: URL comment with line breaks stripped is ended by %0A", async () => {
    const finding = await found(
      "jsurlcomment",
      page(`<a href="javascript:show(1)//__REFLECT__">x</a>`),
      strip(/[\r\n<>"&]/g),
    );
    expect(finding?.aggressive).toContain("\n");
    expect(firstVia(finding, "\n")).toBe("double-url");
  });

  test("a data: URL with < stripped is reached by %3C (sent as %253C)", async () => {
    const finding = await found(
      "datapct",
      page(`<iframe src="data:text/html,__REFLECT__"></iframe>`),
      strip(/[<>"]/g),
    );
    expect(finding?.aggressive).toContain("<");
    expect(firstVia(finding, "<")).toBe("double-url");
  });

  test("a char that only raises nothing is still tried: > in HTML text", async () => {
    const finding = await found("gt", page(`<p>__REFLECT__</p>`), {
      map: { "<": "drop", ">": "drop" },
      custom: decodeEntities,
    });
    expect([firstVia(finding, "<"), firstVia(finding, ">")]).toEqual([
      "html-entity",
      "html-entity",
    ]);
  });
});

describe("every form that gets through is recorded", () => {
  test("each live form of a char, in catalogue order, decoded by the server", async () => {
    const finding = await found("allforms", page(`<p>__REFLECT__</p>`), {
      map: { "<": "drop", ">": "drop" },
      custom: decodeEntities,
    });
    expect(finding?.variants?.["<"]).toEqual([
      { form: "&#60;", via: "html-entity", layer: "server" },
      { form: "&#0060;", via: "html-entity-padded", layer: "server" },
    ]);
  });

  test("a form the page holds as sent and the browser decodes is the browser layer", async () => {
    const finding = await found(
      "browserlayer",
      page(`<a href="javascript:show('__REFLECT__')">x</a>`),
      strip(/['\\<>"&]/g),
    );
    expect(finding?.variants?.["'"]?.[0]).toEqual({
      form: "%27",
      via: "double-url",
      layer: "browser",
    });
  });
});

describe("request layout", () => {
  // A strict decoder rejects the whole value when it holds a %u escape or invalid UTF-8.
  function strict(value: string) {
    return /%u[0-9a-f]{4}|\uFFFD/i.test(value)
      ? "<html><body>Bad Request</body></html>"
      : undefined;
  }

  test("a %u or overlong form does not poison the forms a strict parser takes", async () => {
    const finding = await found(
      "strict",
      page(`<p>__REFLECT__</p>`),
      { map: { "<": "drop", ">": "drop" }, custom: decodeEntities },
      strict,
    );
    expect(finding?.aggressive).toContain("<");
    expect(firstVia(finding, "<")).toBe("html-entity");
  });

  test("a lone %u or overlong form the parser rejects counts as refused", async () => {
    const finding = await found(
      "strict-one",
      page(`<p>__REFLECT__</p>`),
      { map: { "<": "drop" }, custom: decodeEntities },
      strict,
    );
    expect(firstVia(finding, "<")).toBe("html-entity");
    expect(finding?.refusedForms).toBe(2);
  });

  test("the forms go in three requests: the parser-safe ones, %u alone, overlong alone", async () => {
    const sent: string[] = [];
    await found("layout", page(`<p>__REFLECT__</p>`), {
      map: { "<": "drop", ">": "drop" },
      custom: (value) => {
        sent.push(value);
        return value;
      },
    });
    const withForms = sent.filter((value) => /&#60;|%u003C|\uFFFD/.test(value));
    expect(withForms).toHaveLength(3);
    expect(
      withForms.filter((value) => value.includes("&#60;") && /%u|\uFFFD/.test(value)),
    ).toHaveLength(0);
    expect(
      withForms.filter((value) => value.includes("%u003C") && value.includes("\uFFFD")),
    ).toHaveLength(0);
  });

  test("a form with no terminator is followed by a char that cannot extend it", async () => {
    const sent: string[] = [];
    await found("unterminated", page(`<p>__REFLECT__</p>`), {
      map: { "<": "drop", ">": "drop" },
      custom: (value) => {
        sent.push(value);
        return value;
      },
    });
    const safe = sent.find((value) => value.includes("&#60;")) ?? "";
    for (const form of ["&#60", "&#x3c", "&lt", "\\74"]) {
      expect(safe).toMatch(new RegExp(form.replace(/[\\]/g, "\\\\") + "-"));
    }
  });

  test("with Extended probes off no form is sent", async () => {
    configStore.set("extendedProbes", false);
    const sent: string[] = [];
    await found("off", page(`<p>__REFLECT__</p>`), {
      map: { "<": "drop", ">": "drop" },
      custom: (value) => {
        sent.push(value);
        return value;
      },
    });
    expect(sent.some((value) => value.includes("&#60;"))).toBe(false);
  });
});

describe("on a backlogged domain", () => {
  afterEach(() => vi.restoreAllMocks());
  function backlogged() {
    return vi.spyOn(engineStateStore.get().limiter, "isBacklogged").mockReturnValue(true);
  }

  test("a char that raises the severity is still tried; one that raises nothing is not", async () => {
    backlogged();
    const finding = await found("backlog-gt", page(`<p>__REFLECT__</p>`), {
      map: { "<": "drop", ">": "drop" },
      custom: decodeEntities,
    });
    expect(Object.keys(finding?.variants ?? {})).toEqual(["<"]);
    expect(firstVia(finding, "<")).toBe("html-entity");
  });

  test("the line break that ends a javascript: URL comment is still tried", async () => {
    backlogged();
    const finding = await found(
      "backlog-comment",
      page(`<a href="javascript:show(1)//__REFLECT__">x</a>`),
      strip(/[\r\n<>"&]/g),
    );
    expect(firstVia(finding, "\n")).toBe("double-url");
  });

  test("the quote that ends a javascript: URL string is still tried", async () => {
    backlogged();
    const finding = await found(
      "backlog-string",
      page(`<a href="javascript:show('__REFLECT__')">x</a>`),
      strip(/['\\<>"&]/g),
    );
    expect(firstVia(finding, "'")).toBe("double-url");
  });
});

describe("a request refused whole is split until what passes is found", () => {
  // vuln-reflector's waf-canonical filter: the raw chars and their common encodings refuse the
  // value; the server then decodes every entity spelling.
  const canonical = [
    /[<>"']/,
    /%(3c|3e|22|27)|%u00/i,
    /&(lt|gt|quot|apos);|&#(60|62|34|39);/i,
    /\\x(3c|3e|22|27)|\\u00(3c|3e|22|27)/i,
  ];
  function refuse(value: string) {
    return canonical.some((pattern) => pattern.test(value))
      ? "<html><body>Forbidden</body></html>"
      : undefined;
  }
  const namedEntities: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'" };
  function decodeAll(value: string) {
    return value
      .replace(/&#x([0-9a-f]+);?/gi, (_match: string, hex: string) =>
        String.fromCodePoint(parseInt(hex, 16)),
      )
      .replace(/&#(\d+);?/g, (_match: string, digits: string) => String.fromCodePoint(+digits))
      .replace(/&(lt|gt|quot|apos)(;?)/g, (match: string, entityName: string, semi: string) =>
        entityName === "apos" && !semi ? match : (namedEntities[entityName] ?? match),
      );
  }

  test("an uncommon entity spelling the filter misses gets < through", async () => {
    const finding = await found(
      "waf-entity",
      page(`<p>__REFLECT__</p>`),
      { custom: decodeAll },
      refuse,
    );
    expect(finding?.aggressive).toContain("<");
    expect(firstVia(finding, "<")).toBe("html-entity-named-nosemi");
    if (!finding) {
      throw new Error("no confirmed finding for waf-entity");
    }
    expect(finding.refusedForms).toBeGreaterThan(0);
    expect(generateReport(finding)).toMatch(
      /\*\*Refused forms:\*\* \d+ encoded forms made the server refuse the value/,
    );
  });

  test("one refused form among many costs a few requests, not one per form", async () => {
    async function run(name: string, refused?: (v: string) => string | undefined) {
      const sent: string[] = [];
      const finding = await found(
        name,
        page(`<p>__REFLECT__</p>`),
        {
          map: { "<": "drop", ">": "drop" },
          custom: (value) => {
            sent.push(value);
            return decodeEntities(value);
          },
        },
        refused,
      );
      return { f: finding, sent: sent.length };
    }
    const open = await run("waf-none");
    const one = await run("waf-one", (value) =>
      value.includes("&#60;") ? "<html><body>Forbidden</body></html>" : undefined,
    );
    expect(firstVia(one.f, "<")).toBe("html-entity-padded");
    expect(one.f?.refusedForms).toBe(1);
    expect(open.f).toBeDefined();
    expect(open.f?.refusedForms).toBeUndefined();
    expect(one.sent - open.sent).toBeGreaterThan(3);
    expect(one.sent - open.sent).toBeLessThan(20);
  });
});
