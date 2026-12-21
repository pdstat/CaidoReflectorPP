import { cstiFinding, cstiSeverity } from "#analysis/csti";
import { toCanonical, prettyPrintContext } from "#analysis/contextMap";
import ResponseBodyPayloadGenerator from "#payload/responseBodyPayloadGenerator";
import type { PageLibraries, TemplateHit } from "#core/types";

const NONE: PageLibraries = { vue: false, htmx: false, knockout: false };
function hit(over: Partial<TemplateHit>): TemplateHit {
  return {
    where: "text",
    name: "",
    braces: true,
    paren: true,
    lt: true,
    erb: true,
    scopes: [],
    dataHtml: false,
    ...over,
  };
}

describe("cstiFinding", () => {
  test("picks the strongest place the probe landed", () => {
    const found = cstiFinding([hit({}), hit({ scopes: ["AngularJS"] })], NONE);
    expect(found?.label).toBe("Client-Side Template Injection (AngularJS)");
  });

  test("no braces in text gives nothing", () => {
    expect(cstiFinding([hit({ braces: false })], NONE)).toBeUndefined();
  });

  test("a live directive without ( gives nothing", () => {
    expect(
      cstiFinding(
        [hit({ where: "attr", name: "ng-click", paren: false, scopes: ["AngularJS"] })],
        NONE,
      ),
    ).toBeUndefined();
  });

  test("htmx hx-on needs htmx on the page", () => {
    const templateHit = hit({ where: "attr", name: "hx-on:click" });
    expect(cstiFinding([templateHit], NONE)?.label).toBe("Library Data Attribute (hx-on:click)");
    expect(cstiFinding([templateHit], { ...NONE, htmx: true })?.label).toBe(
      "Framework Directive (hx-on:click, htmx)",
    );
  });

  test("Vue shorthand directives need Vue or petite-vue", () => {
    const templateHit = hit({ where: "attr", name: "@click" });
    expect(cstiFinding([templateHit], { ...NONE, vue: true })?.label).toBe(
      "Framework Directive (@click, Vue)",
    );
    expect(cstiFinding([{ ...templateHit, scopes: ["Alpine"] }], NONE)?.label).toBe(
      "Framework Directive (@click, Alpine)",
    );
  });

  test("ng-template needs an AngularJS scope", () => {
    const templateHit = hit({ where: "script", name: "text/ng-template", erb: false });
    expect(cstiFinding([templateHit], NONE)?.label).toBe(
      "Template Delimiters (no framework scope)",
    );
    expect(cstiFinding([{ ...templateHit, scopes: ["AngularJS"] }], NONE)?.label).toBe(
      "Client-Side Template Injection (AngularJS ng-template)",
    );
  });

  test("Bootstrap data-target is a gadget", () => {
    expect(cstiFinding([hit({ where: "attr", name: "data-bs-target" })], NONE)?.label).toBe(
      "Library Data Attribute (data-bs-target)",
    );
  });
});

describe("CSTI labels", () => {
  test.each([
    ["Client-Side Template Injection (AngularJS)", "critical"],
    ["Framework Directive (ng-click, AngularJS)", "critical"],
    ["Bootstrap HTML Data Attribute (data-content)", "high"],
    ["Library Data Attribute (data-bind)", "low"],
    ["Template Delimiters (no framework scope)", "low"],
  ])("%s is a csti context scored %s", (label, severity) => {
    expect(toCanonical(label)).toBe("csti");
    expect(prettyPrintContext(label)).toBe(label);
    expect(cstiSeverity(label)).toBe(severity);
  });
});

describe("templateProbeHits", () => {
  const marks = { p: "PPP", a: "AAA", b: "BBB", c: "CCC", s: "SSS" };
  const probe = "PPP{{AAA}}BBB(CCC<%SSS";

  test("reads text entity-decoded, with the scope roots above it", () => {
    const html = `<div ng-app><p>PPP&#123;&#123;AAA&#125;&#125;BBB(CCC&lt;%SSS</p></div>`;
    const [hit] = new ResponseBodyPayloadGenerator(html).templateProbeHits(marks);
    expect(hit).toMatchObject({
      where: "text",
      braces: true,
      lt: true,
      erb: true,
      scopes: ["AngularJS"],
    });
  });

  test("v-pre above the text clears the scopes", () => {
    const html = `<div v-scope><p v-pre>${probe}</p></div>`;
    expect(new ResponseBodyPayloadGenerator(html).templateProbeHits(marks)[0]?.scopes).toEqual([]);
  });

  test("reports attributes with Bootstrap's data-html and template scripts raw", () => {
    const html =
      `<a data-html="true" data-content="${probe.replace("<", "&lt;")}">x</a>` +
      `<script type="text/template">${probe}</script>`;
    const hits = new ResponseBodyPayloadGenerator(html).templateProbeHits(marks);
    expect(hits).toEqual([
      expect.objectContaining({ where: "attr", name: "data-content", dataHtml: true, lt: true }),
      expect.objectContaining({ where: "script", name: "text/template", erb: true }),
    ]);
  });

  test("style text is not a template position", () => {
    expect(
      new ResponseBodyPayloadGenerator(`<style>${probe}</style>`).templateProbeHits(marks),
    ).toEqual([]);
  });
});

describe("pageLibraries", () => {
  test.each([
    [`<script src="https://unpkg.com/vue@3"></script>`, { vue: true }],
    [`<script src="/js/vue.min.js"></script>`, { vue: true }],
    [`<script src="/js/revue-widget.js"></script>`, { vue: false }],
    [`<script>const app = Vue.createApp({})</script>`, { vue: true }],
    [`<script src="/htmx.org@1.9.10"></script>`, { htmx: true }],
    [`<script>ko.applyBindings(vm)</script>`, { knockout: true }],
  ])("%s", (html, expected) => {
    expect(new ResponseBodyPayloadGenerator(html).pageLibraries()).toMatchObject(expected);
  });
});

describe("templateProbeHits scopes", () => {
  const marks = { p: "pmark", a: "amark", b: "bmark", c: "cmark", s: "smark" };
  const attrNames = [
    "",
    "ng-app",
    "data-ng-app",
    "v-scope",
    "x-data",
    "ng-non-bindable",
    "v-pre",
    "ng-app x-data",
  ];

  // The walk the cached scope chain replaced: from the element up, any ng-non-bindable or
  // v-pre turns interpolation off; otherwise each scope root is listed, nearest first.
  function referenceScopes(attrsByDepth: string[]): string[] {
    const scopes: string[] = [];
    for (const attrs of [...attrsByDepth].reverse()) {
      const names = attrs.split(" ").filter(Boolean);
      if (names.includes("ng-non-bindable") || names.includes("v-pre")) {
        return [];
      }
      if (names.some((name) => ["ng-app", "data-ng-app"].includes(name))) {
        scopes.push("AngularJS");
      }
      if (names.includes("v-scope")) {
        scopes.push("petite-vue");
      }
      if (names.includes("x-data")) {
        scopes.push("Alpine");
      }
    }
    return scopes;
  }

  function rng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
  }

  test("match the ancestor walk on random nesting, with shared ancestors", () => {
    const next = rng(7);
    function pick(): string {
      return attrNames[Math.floor(next() * attrNames.length)] ?? "";
    }
    for (let run = 0; run < 200; run++) {
      // Several leaves under one shared chain, so later hits reuse cached ancestors.
      const shared = Array.from({ length: Math.floor(next() * 4) }, pick);
      const leaves = Array.from({ length: 1 + Math.floor(next() * 3) }, () =>
        Array.from({ length: Math.floor(next() * 3) }, pick),
      );
      function open(attrs: string[]) {
        return attrs.map((attr) => `<div ${attr}>`).join("");
      }
      function close(attrs: string[]) {
        return "</div>".repeat(attrs.length);
      }
      const html =
        open(shared) +
        leaves
          .map(
            (leaf, i) =>
              `<span>${open(leaf)}${marks.p}{{${marks.a}}}${marks.b}#${String(i)}${close(leaf)}</span>`,
          )
          .join("") +
        close(shared);
      const hits = new ResponseBodyPayloadGenerator(html).templateProbeHits(marks);
      expect([html, hits.map((hit) => hit.scopes)]).toEqual([
        html,
        leaves.map((leaf) => referenceScopes([...shared, ...leaf])),
      ]);
    }
  });
});
