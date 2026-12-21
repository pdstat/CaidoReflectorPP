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
export function refererDrops(char: string): boolean {
  return REFERER_ENCODED.has(char) || SCHEME_VARIANTS.includes(char);
}

const HEADER_SOURCE = "Header";
const ORIGIN_HEADER = "origin";
const REFERER_HEADER = "referer";

export function isRefererParam(param: { key?: string; source?: string }): boolean {
  return param.source === HEADER_SOURCE && /^header:referer$/i.test(param.key ?? "");
}

function requestHeaderName(param: AnalyzedReflectedParameter): string | undefined {
  if (param.source !== "Header") {
    return undefined;
  }
  return param.name.replace(/^header:/i, "").toLowerCase();
}

function refererDeliverable(param: AnalyzedReflectedParameter): AnalyzedReflectedParameter {
  const chars = param.aggressive ?? [];
  const kept = chars.filter((char) => !refererDrops(char));
  if (kept.length === chars.length || !param.confirmed) {
    return param;
  }
  const rescored = classifySeverity({
    confirmed: true,
    context: param.context,
    allowedChars: kept,
    isJsResponse: param.isJsResponse,
    header: (param.headers?.length ?? 0) > 0,
    headerNames: param.headers,
    redirectPosition: param.redirectPosition,
  });
  // Fewer chars never raise a tier; the lower of the two keeps any cap the body scan applied.
  const severity =
    SEVERITY_ORDER[rescored] > SEVERITY_ORDER[param.severity] ? rescored : param.severity;
  return { ...param, aggressive: kept.length ? kept : undefined, severity };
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
  if (!header || header === ORIGIN_HEADER) {
    return param;
  }
  if (header === REFERER_HEADER) {
    return refererDeliverable(param);
  }
  return capHeaderSourced(param);
}

export function applyRequestHeaderDelivery(
  reflections: AnalyzedReflectedParameter[],
): AnalyzedReflectedParameter[] {
  return reflections.map((param) => requestHeaderDeliverable(param));
}
