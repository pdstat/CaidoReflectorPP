// The case a server forced a param value into before reflecting it.
export type CaseFold = "upper" | "lower";
// A decoding the server applied to a param value before reflecting it (gap plan E6), or the
// case it forced the value into.
export type RawQueryCache = "unkeyed" | "decoded-key" | "raw-key";

export type ServerDecoder =
  "plus" | "url3" | "entity" | "js" | "nfkc" | "css" | "percentU" | CaseFold;

export type ParamSource =
  | "URL"
  | "UrlJson"
  | "Cookie"
  | "Body"
  | "BodyJson"
  | "BodyJsonRaw"
  | "Header"
  | "Path"
  | "ParamName"
  | "RawUrl"
  | "UrlB64"
  | "BodyB64";

// How a wrapped value is carried: re-applied to every probe (utils/wrapped.ts).
export type Wrapping = "base64" | "base64url" | "jwt";

// A form a char got through in: the text sent, its catalogue name (analysis/transforms.ts), and
// the layer that turned it back into the char. "server": the response holds the raw char.
// "browser": the response holds the form, which the context decodes where it lands.
export interface EncodingVariant {
  form: string;
  via: string;
  layer: "server" | "browser";
}

export type SeverityTier = "critical" | "high" | "medium" | "low" | "info";

// What traps a value in the JS an event handler or javascript: URL runs: the delimiter of the
// string around it, or a // comment (only a line break ends it).
export type JsTrap = "'" | '"' | "`" | "comment";

// Gadget catalogue (docs/reflection-gap-plan.md). Add a type only when a rule produces it.
export type GadgetType =
  | "name-control"
  | "inert-script-block"
  | "external-resource-host"
  | "sink-fed-string"
  | "template-delimiter"
  | "library-data-attr"
  | "template-error"
  | "charset-control"
  | "content-type-param"
  | "header-source"
  | "content-disposition"
  | "rfd"
  | "link-header"
  | "sw-scope"
  | "isolation-weaken"
  | "clear-site-data"
  | "cache-control"
  | "sourcemap"
  | "timing-allow-origin"
  | "cors-allow-list"
  | "unverified-jwt"
  | "no-charset"
  | "referrer-policy"
  | "meta-csp"
  | "cache-poison-candidate"
  | "sse-injection"
  | "jsonp-callback"
  | "target-control"
  | "rel-control"
  | "nonce-reflect"
  | "sri-control"
  | "iframe-policy"
  | "form-control"
  | "invoker-control"
  | "accesskey-control"
  | "csp-report-only"
  | "connection-allowlist"
  | "content-encoding"
  | "nosniff-control"
  | "speculation-rules";

// Where a client-side template probe landed and what arrived in the DOM there
// (docs/reflection-gap-plan.md, Q6/Q8/Q21). Text and attribute values are entity-decoded,
// as a framework reads them; a template script is read as raw text.
export interface TemplateHit {
  where: "text" | "attr" | "script";
  // The attribute name (where: attr) or the script type (where: script), lowercased.
  name: string;
  braces: boolean;
  paren: boolean;
  lt: boolean;
  erb: boolean;
  // Framework scope roots above the position, stopping at ng-non-bindable / v-pre.
  scopes: Array<"AngularJS" | "petite-vue" | "Alpine">;
  // The element has data-html="true" or data-bs-html="true" (Bootstrap).
  dataHtml: boolean;
}

// Template libraries a page visibly loads (script src or an inline bootstrap call).
export interface PageLibraries {
  vue: boolean;
  htmx: boolean;
  knockout: boolean;
}

// What a URL in a body attribute loads or navigates to (docs/reflection-gap-plan.md, Q4).
export type UrlSink =
  | "script"
  | "base-script"
  | "base"
  | "stylesheet"
  | "form-sensitive"
  | "form"
  | "meta-refresh"
  | "frame"
  | "link"
  | "media";

// "credentialed": the browser's credentials were sent and the server allows them, so data
// behind them is readable. "credentials-unseen": the server allows credentials but none were
// sent on this request. "private-network": a host only a victim's browser can reach.
export type CorsExposure = "credentialed" | "credentials-unseen" | "private-network";

export type RedirectPosition =
  | "full-url"
  | "scheme"
  | "host"
  | "host-suffix"
  | "subdomain"
  | "userinfo"
  | "path-root"
  | "path"
  | "query"
  | "fragment"
  | "unknown";

export const SEVERITY_ORDER: Record<SeverityTier, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

export interface ReflectedParameter {
  name: string;
  matches: Array<[number, number]>;
  // How many times a unique probe marker reflected, when it differs from matches.length: the
  // baseline value can also occur where the param never reaches (a common word or origin).
  reflectionCount?: number;
  context: string;
  aggressive?: string[] | undefined;
  source?: ParamSource | undefined;
  headers?: string[];
  value?: string | undefined;
  severity: SeverityTier;
  confirmed: boolean;
  redirectPosition?: RedirectPosition | undefined;
  // The value's text, when only probes sent after it confirmed: the server takes only values
  // that start with it, so a payload must too.
  probedAfterValue?: string;
  // The redirect target a probe proved, with an attacker's host: reported as the test in place
  // of the generic one for the position ("//evil.com/" for a server that takes a relative path).
  redirectTest?: string | undefined;
  gadget?: GadgetType;
  // An excerpt of a probe response showing the proof, for a finding whose proof is not in
  // the baseline body (a server-side template product or engine error).
  evidence?: string | undefined;
  // Per char that got through only in another form, every such form (docs/reflection-gap-plan.md,
  // E8), in catalogue order.
  variants?: Record<string, EncodingVariant[]>;
  // How many encoded forms made the server refuse the value outright.
  refusedForms?: number;
  // The severity before a request-header value was capped to low (analysis/delivery.ts).
  uncapped?: SeverityTier;
  // What a reflected Access-Control-Allow-Origin lets the echoed origin read
  // (analysis/headerReflection.ts).
  corsExposure?: CorsExposure | undefined;
  // Origins whose CSP script-src allows this JSONP endpoint (analysis/jsonp.ts).
  cspBypassFor?: string[];
  // The value reflected only after the server decoded it this way (utils/text.ts).
  serverDecodes?: ServerDecoder;
  // The string or comment trapping the value in a handler or javascript: URL.
  jsTrap?: JsTrap;
  // How a cache in front of a raw query reflection keys the query (analysis/rawQueryCache.ts).
  rawQueryCache?: RawQueryCache;
}

export interface AnalyzedReflectedParameter extends ReflectedParameter {
  otherContexts?: Record<string, number> | undefined;
  // The reflection is in a standalone JavaScript response, so the browser never parses it
  // as HTML. Reporting uses this to suggest a JS-only breakout rather than a "</script>"
  // HTML escape that cannot fire here (scoring already suppresses that critical path).
  isJsResponse?: boolean | undefined;
}

export interface RequestParameter {
  key: string;
  value: string | undefined;
  source: ParamSource;
  method: string;
  code: number;
  parentKey?: string;
  jsonPath?: string[];
  wrapping?: Wrapping;
  // Sent in front of every probe, encoded as the source needs: a request header the request
  // did not carry (analysis/cache.ts), or the param's own value for a server that takes only
  // values that start with it. A `cacheBuster` pair gets a fresh value on every probe.
  valuePrefix?: string;
  cacheBuster?: string;
}

// The only SDK surface the payload generators use: logging.
export type LogSdk = { console: { log: (msg: string) => void } };
