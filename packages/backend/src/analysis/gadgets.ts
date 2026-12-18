import type { AnalyzedReflectedParameter, GadgetType } from "#core/types";

import { CONTEXT, toCanonical } from "#analysis/contextMap";
import { dispositionGadget, responseHeaderGadget } from "#analysis/responseHeaders";
import { charsetMetaGadget } from "#analysis/charsetMeta";
import { parseUrlControlLabel } from "#analysis/urlControl";
import { sseInjection } from "#analysis/xmlSse";
import { attributeControlGadget } from "#analysis/attributeControl";

function upstreamGadget(gadget: GadgetType | undefined): GadgetType | undefined {
  if (
    gadget === "header-source" ||
    gadget === "cache-poison-candidate" ||
    gadget === "unverified-jwt"
  ) {
    return gadget;
  }
  return undefined;
}

function anySeverityGadget(
  canonical: string,
  param: AnalyzedReflectedParameter,
): GadgetType | undefined {
  // The host of an image, media or other passive resource: leaks the Referer and request
  // timing, and feeds attacker content to whatever reads the resource.
  if (canonical === CONTEXT.URL_CONTROL) {
    const parsed = parseUrlControlLabel(param.context);
    if (parsed?.position === "host" && parsed.sink === "media") {
      return "external-resource-host";
    }
  }
  // A line break in an event stream field: the value can add its own events (Q16).
  if (canonical === CONTEXT.EVENT_STREAM && sseInjection(param.aggressive ?? [])) {
    return "sse-injection";
  }
  return undefined;
}

function markupLowGadget(canonical: string, context: string): GadgetType | undefined {
  // Letters-only (or otherwise sealed) control of a tag or attribute name can still add
  // boolean attributes (hidden, autofocus, inert, popover) or rename the element.
  if (canonical === CONTEXT.TAG_NAME || canonical === CONTEXT.ATTRIBUTE_NAME) {
    return "name-control";
  }
  // A script data block without a "</script>" breakout: inert unless a library reads it.
  if (canonical === CONTEXT.SCRIPT_DATA_BLOCK) {
    return "inert-script-block";
  }
  // A script string that reaches a sink but cannot break it (no runtime "<", no working
  // scheme): one filter bypass away from DOM XSS.
  if (canonical === CONTEXT.JS_SINK) {
    return "sink-fed-string";
  }
  // "{{ }}" that arrive outside any framework scope, and data attributes a library reads
  // (directives on a page without the framework, Bootstrap data-content/target, ...).
  if (canonical === CONTEXT.CSTI) {
    return /^template delimiters/i.test(context) ? "template-delimiter" : "library-data-attr";
  }
  // A template engine that fails on template syntax but evaluated none of the polyglot.
  if (canonical === CONTEXT.SSTI) {
    return "template-error";
  }
  return undefined;
}

function headerLowGadget(
  canonical: string,
  param: AnalyzedReflectedParameter,
): GadgetType | undefined {
  // Charset control with nothing reflected in the body to re-encode, or a value that can
  // only add Content-Type parameters.
  if (canonical === CONTEXT.CONTENT_DISPOSITION) {
    return dispositionGadget(param.context);
  }
  // Isolation, cache, reporting and other headers whose control only helps a chain (Q11).
  if (canonical === CONTEXT.RESPONSE_HEADER) {
    return responseHeaderGadget(param.headers ?? []);
  }
  // No declared charset; a value setting a meta charset, referrer policy or CSP (Q13, Q22).
  if (canonical === CONTEXT.CHARSET_SNIFFING || canonical === CONTEXT.META_TAG) {
    return charsetMetaGadget(param.context);
  }
  return undefined;
}

function valueLowGadget(canonical: string, context: string): GadgetType | undefined {
  // A callback name restricted to identifier chars: SOME, or a CSP bypass elsewhere (Q20).
  if (canonical === CONTEXT.JSONP_CALLBACK) {
    return "jsonp-callback";
  }
  // A value in target, rel, nonce, sandbox, a form attribute, ... (Q21).
  if (canonical === CONTEXT.ATTRIBUTE_CONTROL) {
    return attributeControlGadget(context);
  }
  if (canonical === CONTEXT.CONTENT_TYPE) {
    return /\(charset\)$/i.test(context) ? "charset-control" : "content-type-param";
  }
  return undefined;
}

// Gadget rules from docs/reflection-gap-plan.md. A gadget is a confirmed reflection that is
// not exploitable on its own but is useful in a chain. The flag is orthogonal to severity:
// a gadget keeps its standalone severity (often low) and reports through "Log gadget findings".
export function gadgetFor(param: AnalyzedReflectedParameter): GadgetType | undefined {
  if (!param.confirmed) {
    return undefined;
  }
  // Set upstream, at any severity: a request header a victim's browser does not send
  // (analysis/delivery.ts), the same on a cacheable response (analysis/cache.ts), and a JWT
  // claim changed without re-signing that still reflected (the body scan).
  const upstream = upstreamGadget(param.gadget);
  if (upstream !== undefined) {
    return upstream;
  }
  const canonical = toCanonical(param.context) ?? param.context;
  if (param.severity !== "low") {
    return anySeverityGadget(canonical, param);
  }
  return (
    anySeverityGadget(canonical, param) ??
    markupLowGadget(canonical, param.context) ??
    headerLowGadget(canonical, param) ??
    valueLowGadget(canonical, param.context)
  );
}

// Sets `gadget` on each reflection, then drops low findings unless low findings are logged
// or the reflection is a gadget and gadget findings are logged.
export function selectReportable(
  reflections: AnalyzedReflectedParameter[],
  opts: { logLow: boolean; logGadgets: boolean },
): AnalyzedReflectedParameter[] {
  const out: AnalyzedReflectedParameter[] = [];
  for (const param of reflections) {
    const gadget = gadgetFor(param);
    const annotated = gadget ? { ...param, gadget } : param;
    if (annotated.severity !== "low" || opts.logLow || (gadget && opts.logGadgets)) {
      out.push(annotated);
    }
  }
  return out;
}
