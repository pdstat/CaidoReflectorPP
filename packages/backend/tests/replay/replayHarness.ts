// Offline replay harness for the finding-audit self-improving loop.
//
// A finding's `confirmed`/chars/severity are decided by *probe* responses that are sent
// live during detection and never stored. A single captured request/response therefore
// cannot reproduce a confirmed verdict offline. This harness closes that gap by modelling
// the server's reflection behaviour as a transformation, not by replaying fixed bytes:
// each fixture is a tiny "mock vulnerable server" that, for ANY probe value the real
// detection code injects (random markers included), regenerates the response by inserting
// the (decoded) injected value into a captured template and applying a per-character
// escaping map observed at capture time.
//
// The harness drives the REAL detection functions (checkBodyReflections /
// checkHeaderReflections) through a mocked `sdk.requests.send`, exactly as the existing
// unit tests do, so a fixture is a permanent, deterministic regression fixture for a real
// finding without needing the live target on re-runs.

import { checkBodyReflections } from "#analysis/bodyReflection/bodyReflection";
import { checkHeaderReflections } from "#analysis/headerReflection";
import { checkSsti } from "#analysis/ssti";
import { configStore } from "#stores/configStore";
import { buildStructuredDataBlock } from "#analysis/reporting";
import { SETTINGS } from "shared/settings";
import { unescape as lenientUnescape } from "node:querystring";

// Mirror of packages/frontend/src/core/constants.ts NO_SNIFF_CONTENT_TYPES. The backend has
// no built-in default -- the frontend pushes this set at runtime -- so the harness must seed
// it to reproduce production gating. Keep in sync with the frontend list.
export const DEFAULT_NO_SNIFF_CONTENT_TYPES = SETTINGS.noSniffContentTypes.default;

export type EscapeMode = "raw" | "drop" | "htmlentity" | "backslash" | "percent";

export interface EscapeSpec {
  default?: EscapeMode;
  map?: Record<string, EscapeMode>;
  sequences?: Record<string, string>;
  /**
   * After the per-char pass and before `sequences`, JSON-string-escape the value this many
   * times (" and \ escaped per layer), e.g. 2 for a JSON string nested in a JS string literal.
   */
  jsonStringLayers?: number;
  /** Last step: arbitrary server transform the declarative options cannot express. */
  custom?: (value: string) => string;
}

export interface ReflectionSpec {
  /** Where the reflected parameter comes from. */
  source: "URL" | "Body" | "BodyJsonRaw" | "Header" | "Cookie" | "Path";
  /**
   * The parameter name the value is carried in (URL/Body), the cookie name, the request header
   * name, or for Path the index of the segment among the non-empty ones.
   */
  param: string;
  /** For BodyJsonRaw: the JSON path to the reflected string leaf in the request body. */
  jsonPath?: string[];
  /**
   * Response body with every occurrence of the reflected value replaced by the sentinel
   * `__REFLECT__`. The prober substitutes the (transformed) injected value back in.
   */
  bodyTemplate?: string;
  /** Same idea for response headers (e.g. { Location: "https://h/p?x=__REFLECT__" }). */
  headerTemplates?: Record<string, string>;
  /**
   * Per-character transformation the server applies to the reflected value. `sequences`
   * replaces multi-char sequences last (e.g. { "</": "\\u003C/" } for a
   * serializer that escapes "</" while a lone "<" survives).
   */
  escape?: EscapeSpec | undefined;
  /**
   * Extra sentinels for positions the server escapes differently from `escape`, e.g.
   * { __REFLECT_HTML__: { map: { "<": "htmlentity" } } } for an HTML-text copy of a value
   * that is JS-escaped elsewhere on the page. Must not contain `__REFLECT__` as a substring.
   */
  extraSentinels?: Record<string, EscapeSpec>;
}

export interface ReplayFixture {
  /** Human label, e.g. the endpoint or finding id this was captured from. */
  name: string;
  request: {
    query?: string;
    body?: string;
    method?: string;
    cookies?: string;
    https?: boolean;
    host?: string;
    path?: string;
    contentType?: string;
    headers?: Record<string, string>;
  };
  /** The recorded baseline response (pre-probe). */
  baseline: {
    body?: string;
    code?: number;
    headers?: Record<string, string | string[]>;
  };
  /** Status of a probe response, from the injected value (e.g. a 500 on a template error). */
  probeCode?: ((injected: string) => number) | undefined;
  /** A whole probe body that replaces the reflection, e.g. a filter's error page; undefined reflects. */
  probeBody?: (injected: string) => string | undefined;
  reflection: ReflectionSpec;
  /**
   * Plugin configuration in effect when the finding was produced. Part of faithfully
   * reproducing a finding offline. Defaults to production defaults when omitted.
   */
  config?: {
    noSniffContentTypes?: string[];
    checkJsResponseReflections?: boolean;
  };
}

const SENTINEL = "__REFLECT__";

const htmlEntity = (ch: string): string => {
  switch (ch) {
    case "<":
      return "&lt;";
    case ">":
      return "&gt;";
    case "&":
      return "&amp;";
    case '"':
      return "&quot;";
    case "'":
      return "&#39;";
    default:
      return ch;
  }
};

const transformChar = (ch: string, mode: EscapeMode): string => {
  switch (mode) {
    case "raw":
      return ch;
    case "drop":
      return "";
    case "htmlentity":
      return htmlEntity(ch);
    case "backslash":
      return "\\" + ch;
    case "percent":
      return encodeURIComponent(ch);
    default:
      return ch;
  }
};

const applyEscape = (value: string, escape?: EscapeSpec): string => {
  const map = escape?.map ?? {};
  const def: EscapeMode = escape?.default ?? "raw";
  let out = "";
  for (const ch of value) {
    out += transformChar(ch, map[ch] ?? def);
  }
  for (let i = 0; i < (escape?.jsonStringLayers ?? 0); i++) {
    out = JSON.stringify(out).slice(1, -1);
  }
  for (const [seq, replacement] of Object.entries(escape?.sequences ?? {})) {
    out = out.split(seq).join(replacement);
  }
  return escape?.custom ? escape.custom(out) : out;
};

// Decodes as Express does (querystring.unescape): a malformed sequence such as an overlong
// %C0%BC becomes U+FFFD instead of failing the whole value.
const safeDecode = (v: string): string => lenientUnescape(v.replace(/\+/g, "%20"));

/** Extract the current value of the reflected param from a mutated request spec. */
const extractInjected = (spec: any, reflection: ReflectionSpec): string | undefined => {
  if (reflection.source === "BodyJsonRaw") {
    const body = spec.getBody?.()?.toText?.() || "";
    try {
      let target: any = JSON.parse(body);
      for (const seg of reflection.jsonPath ?? []) {
        target = target[/^\d+$/.test(seg) ? parseInt(seg, 10) : seg];
        if (target == null) {
          return undefined;
        }
      }
      return typeof target === "string" ? target : undefined;
    } catch {
      return undefined;
    }
  }
  if (reflection.source === "Header") {
    return spec.getHeader?.(reflection.param)?.[0];
  }
  // A cookie parser URL-decodes the value but leaves "+"; a router decodes a path segment.
  if (reflection.source === "Cookie") {
    for (const pair of (spec.getHeader?.("Cookie")?.[0] ?? "").split(/;\s*/)) {
      const eq = pair.indexOf("=");
      if (eq !== -1 && pair.slice(0, eq) === reflection.param) {
        return lenientUnescape(pair.slice(eq + 1));
      }
    }
    return undefined;
  }
  if (reflection.source === "Path") {
    const segment = (spec.getPath?.() ?? "").split("/").filter(Boolean)[Number(reflection.param)];
    return segment === undefined ? undefined : lenientUnescape(segment);
  }
  const raw =
    reflection.source === "Body" ? spec.getBody?.()?.toText?.() || "" : spec.getQuery?.() || "";
  for (const pair of raw.split("&")) {
    const eq = pair.indexOf("=");
    if (eq === -1) {
      continue;
    }
    if (pair.slice(0, eq) === reflection.param) {
      return safeDecode(pair.slice(eq + 1));
    }
  }
  return undefined;
};

const substitute = (template: string, injected: string, r: ReflectionSpec): string => {
  let out = template;
  for (const [sentinel, spec] of Object.entries(r.extraSentinels ?? {})) {
    out = out.split(sentinel).join(applyEscape(injected, spec));
  }
  return out.split(SENTINEL).join(applyEscape(injected, r.escape));
};

/**
 * Build a mocked SDK whose `requests.send` behaves like the fixture's vulnerable server:
 * it reads the probe's injected value, transforms it per the escape map, and reflects it
 * into the body/header templates. This is what makes confirmation deterministic offline.
 */
export const buildReplaySdk = (fixture: ReplayFixture) =>
  ({
    console: { log: () => {} },
    requests: {
      send: async (spec: any) => {
        const injected = extractInjected(spec, fixture.reflection) ?? "";
        const r = fixture.reflection;
        const body =
          fixture.probeBody?.(injected) ??
          (r.bodyTemplate != null
            ? substitute(r.bodyTemplate, injected, r)
            : (fixture.baseline.body ?? ""));
        const headers: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(fixture.baseline.headers ?? {})) {
          headers[k] = v;
        }
        for (const [k, tpl] of Object.entries(r.headerTemplates ?? {})) {
          headers[k] = substitute(tpl, injected, r);
        }
        return {
          response: {
            getCode: () => fixture.probeCode?.(injected) ?? fixture.baseline.code ?? 200,
            getBody: () => ({ toText: () => body }),
            getHeaders: () => headers,
            getHeader: (name: string) => {
              const h = headers[name];
              if (h == null) {
                return undefined;
              }
              return Array.isArray(h) ? h : [h];
            },
          },
        };
      },
    },
  }) as any;

const buildRequest = (fixture: ReplayFixture) => ({
  toSpec: () => {
    let query = fixture.request.query ?? "";
    let body = fixture.request.body ?? "";
    let path = fixture.request.path ?? "/path";
    const headers: Record<string, string> = { ...fixture.request.headers };
    return {
      getQuery: () => query,
      setQuery: (q: string) => {
        query = q;
      },
      getMethod: () => fixture.request.method ?? (body ? "POST" : "GET"),
      getHeaders: () => headers,
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
      getHeader: (name: string) => {
        if (headers[name] !== undefined) {
          return [headers[name]];
        }
        if (name === "Cookie" && fixture.request.cookies) {
          return [fixture.request.cookies];
        }
        if (name === "Content-Type") {
          if (fixture.request.contentType) {
            return [fixture.request.contentType];
          }
          if (body) {
            return ["application/x-www-form-urlencoded"];
          }
        }
        return undefined;
      },
      getBody: () => (body ? { toText: () => body } : undefined),
      setBody: (v: string) => {
        body = v;
      },
      getTls: () => !!fixture.request.https,
      getHost: () => fixture.request.host ?? "example.com",
      getPath: () => path,
      setPath: (p: string) => {
        path = p;
      },
    };
  },
});

const buildBaselineResponse = (fixture: ReplayFixture) => ({
  getCode: () => fixture.baseline.code ?? 200,
  getBody: () => ({ toText: () => fixture.baseline.body ?? "" }),
  getHeaders: () => fixture.baseline.headers ?? {},
  getHeader: (name: string) => {
    const h = fixture.baseline.headers?.[name];
    if (h == null) {
      return undefined;
    }
    return Array.isArray(h) ? h : [h];
  },
});

export interface ReplayResult {
  body: any[];
  header: any[];
  ssti: any[];
}

/**
 * Run a fixture through the real detection code and return the body + header findings
 * (AnalyzedReflectedParameter[]). Assert on context / severity / confirmed / chars to
 * regression-test a captured real-world case without the live target.
 */
export const runFixture = async (fixture: ReplayFixture): Promise<ReplayResult> => {
  // Seed plugin config to match the environment the finding was produced in.
  configStore.set(
    "noSniffContentTypes",
    fixture.config?.noSniffContentTypes ?? DEFAULT_NO_SNIFF_CONTENT_TYPES,
  );
  configStore.set("checkJsResponseReflections", fixture.config?.checkJsResponseReflections ?? true);
  const sdk = buildReplaySdk(fixture);
  const request = buildRequest(fixture);
  const response = buildBaselineResponse(fixture);
  const reflected: any[] = [];
  const body = await checkBodyReflections({ request, response }, sdk, false, reflected);
  const header = await checkHeaderReflections(request, response, sdk, reflected);
  const ssti = await checkSsti(request, response, sdk, reflected);
  // The finding data run() would build from these, so tests/contracts/setup.ts checks every
  // fixture's findings against the REFLECTOR_DATA contract.
  const found = [...body, ...header, ...ssti];
  if (found.length > 0) {
    buildStructuredDataBlock(found);
  }
  return { body, header, ssti };
};
