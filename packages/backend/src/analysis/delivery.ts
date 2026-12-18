import { type AnalyzedReflectedParameter, SEVERITY_ORDER } from "#core/types";
import { SCHEME_VARIANTS } from "#utils/scheme";
import { CONTEXT, toCanonical } from "#analysis/contextMap";
import { classifySeverity } from "#analysis/scoring";

// Findings whose value comes from a request header are scored by what an attacker can make a
// victim's browser send there (docs/reflection-gap-plan.md, step 8):
//
// - Referer: the attacker's own page URL, sent in full under Referrer-Policy: unsafe-url. A
//   char arrives raw when either the path or the query leaves it raw: ' survives in the path,
//   ` { } in the query. Browsers percent-encode the rest in both (the WHATWG path and query
//   percent-encode sets), and it always starts with the attacker's http(s) origin, so a
//   javascript: scheme never arrives. Host control of a URL is real.
// - Origin: the attacker's origin. A reflected Origin is scored as it stands (CORS).
// - Anything else (User-Agent, X-Forwarded-For, Accept-Language, custom headers): a victim's
//   browser cannot be made to send a chosen value. A finding above low is capped at low as
//   a header-source gadget; it needs a cache or another way to set the header.
//   Server-side template injection is exempt: the attacker sends that request themselves.

const REFERER_ENCODED = new Set(['"', "<", ">", " ", "#", "\t", "\n", "\r"]);

// A char that never arrives raw in a Referer.
export function refererDrops(c: string): boolean {
  return REFERER_ENCODED.has(c) || SCHEME_VARIANTS.includes(c);
}

export function isRefererParam(p: { key?: string; source?: string }): boolean {
  return p.source === "Header" && /^header:referer$/i.test(p.key ?? "");
}

function requestHeaderName(p: AnalyzedReflectedParameter): string | undefined {
  if (p.source !== "Header") {
    return undefined;
  }
  return p.name.replace(/^header:/i, "").toLowerCase();
}

function refererDeliverable(p: AnalyzedReflectedParameter): AnalyzedReflectedParameter {
  const chars = p.aggressive ?? [];
  const kept = chars.filter((c) => !refererDrops(c));
  if (kept.length === chars.length || !p.confirmed) {
    return p;
  }
  const rescored = classifySeverity({
    confirmed: true,
    context: p.context,
    allowedChars: kept,
    isJsResponse: p.isJsResponse,
    header: (p.headers?.length ?? 0) > 0,
    headerNames: p.headers,
    redirectPosition: p.redirectPosition,
  });
  // Fewer chars never raise a tier; the lower of the two keeps any cap the body scan applied.
  const severity = SEVERITY_ORDER[rescored] > SEVERITY_ORDER[p.severity] ? rescored : p.severity;
  return { ...p, aggressive: kept.length ? kept : undefined, severity };
}

function capHeaderSourced(param: AnalyzedReflectedParameter): AnalyzedReflectedParameter {
  const canonical = toCanonical(param.context) ?? param.context;
  if (!param.confirmed || param.severity === "low" || param.severity === "info") {
    return param;
  }
  if (canonical === CONTEXT.SSTI) {
    return param;
  }
  return { ...param, severity: "low", gadget: "header-source", uncapped: param.severity };
}

function requestHeaderDeliverable(param: AnalyzedReflectedParameter): AnalyzedReflectedParameter {
  const header = requestHeaderName(param);
  if (!header || header === "origin") {
    return param;
  }
  if (header === "referer") {
    return refererDeliverable(param);
  }
  return capHeaderSourced(param);
}

export function applyRequestHeaderDelivery(
  reflections: AnalyzedReflectedParameter[],
): AnalyzedReflectedParameter[] {
  return reflections.map((param) => requestHeaderDeliverable(param));
}
