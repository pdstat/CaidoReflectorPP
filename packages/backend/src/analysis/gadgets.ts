import type { AnalyzedReflectedParameter, GadgetType } from "#core/types";

import { CONTEXT, toCanonical } from "#analysis/contextMap";
import { dispositionGadget, responseHeaderGadget } from "#analysis/responseHeaders";
import { charsetMetaGadget } from "#analysis/charsetMeta";
import { parseUrlControlLabel } from "#analysis/urlControl";
import { sseInjection } from "#analysis/xmlSse";
import { attributeControlGadget } from "#analysis/attributeControl";

// Gadget rules from docs/reflection-gap-plan.md. A gadget is a confirmed reflection that is
// not exploitable on its own but is useful in a chain. The flag is orthogonal to severity:
// a gadget keeps its standalone severity (often low) and is reported through the separate
// "Log gadget findings" channel even when low findings are hidden.
export function gadgetFor(p: AnalyzedReflectedParameter): GadgetType | undefined {
  if (!p.confirmed) {
    return undefined;
  }
  // Set upstream, at any severity: a request header a victim's browser does not send
  // (analysis/delivery.ts), the same on a cacheable response (analysis/cache.ts), and a JWT
  // claim changed without re-signing that still reflected (the body scan).
  if (
    p.gadget === "header-source" ||
    p.gadget === "cache-poison-candidate" ||
    p.gadget === "unverified-jwt"
  ) {
    return p.gadget;
  }
  const canonical = toCanonical(p.context) ?? p.context;
  // Letters-only (or otherwise sealed) control of a tag or attribute name can still add
  // boolean attributes (hidden, autofocus, inert, popover) or rename the element.
  if (
    (canonical === CONTEXT.TAG_NAME || canonical === CONTEXT.ATTRIBUTE_NAME) &&
    p.severity === "low"
  ) {
    return "name-control";
  }
  // A script data block without a "</script>" breakout: inert unless a library reads it.
  if (canonical === CONTEXT.SCRIPT_DATA_BLOCK && p.severity === "low") {
    return "inert-script-block";
  }
  // The host of an image, media or other passive resource: leaks the Referer and request
  // timing, and feeds attacker content to whatever reads the resource.
  if (canonical === CONTEXT.URL_CONTROL) {
    const parsed = parseUrlControlLabel(p.context);
    if (parsed?.position === "host" && parsed.sink === "media") {
      return "external-resource-host";
    }
  }
  // A script string that reaches a sink but cannot break it (no runtime "<", no working
  // scheme): one filter bypass away from DOM XSS.
  if (canonical === CONTEXT.JS_SINK && p.severity === "low") {
    return "sink-fed-string";
  }
  // "{{ }}" that arrive outside any framework scope, and data attributes a library reads
  // (directives on a page without the framework, Bootstrap data-content/target, ...).
  if (canonical === CONTEXT.CSTI && p.severity === "low") {
    return /^template delimiters/i.test(p.context) ? "template-delimiter" : "library-data-attr";
  }
  // A template engine that fails on template syntax but evaluated none of the polyglot.
  if (canonical === CONTEXT.SSTI && p.severity === "low") {
    return "template-error";
  }
  // Charset control with nothing reflected in the body to re-encode, or a value that can
  // only add Content-Type parameters.
  if (canonical === CONTEXT.CONTENT_DISPOSITION && p.severity === "low") {
    return dispositionGadget(p.context);
  }
  // Isolation, cache, reporting and other headers whose control only helps a chain (Q11).
  if (canonical === CONTEXT.RESPONSE_HEADER && p.severity === "low") {
    return responseHeaderGadget(p.headers ?? []);
  }
  // No declared charset; a value setting a meta charset, referrer policy or CSP (Q13, Q22).
  if (
    (canonical === CONTEXT.CHARSET_SNIFFING || canonical === CONTEXT.META_TAG) &&
    p.severity === "low"
  ) {
    return charsetMetaGadget(p.context);
  }
  // A line break in an event stream field: the value can add its own events (Q16).
  if (canonical === CONTEXT.EVENT_STREAM && sseInjection(p.aggressive ?? [])) {
    return "sse-injection";
  }
  // A callback name restricted to identifier chars: SOME, or a CSP bypass elsewhere (Q20).
  if (canonical === CONTEXT.JSONP_CALLBACK && p.severity === "low") {
    return "jsonp-callback";
  }
  // A value in target, rel, nonce, sandbox, a form attribute, ... (Q21).
  if (canonical === CONTEXT.ATTRIBUTE_CONTROL && p.severity === "low") {
    return attributeControlGadget(p.context);
  }
  if (canonical === CONTEXT.CONTENT_TYPE && p.severity === "low") {
    return /\(charset\)$/i.test(p.context) ? "charset-control" : "content-type-param";
  }
  return undefined;
}

// Sets `gadget` on each reflection, then drops low findings unless low findings are logged
// or the reflection is a gadget and gadget findings are logged.
export function selectReportable(
  reflections: AnalyzedReflectedParameter[],
  opts: { logLow: boolean; logGadgets: boolean },
): AnalyzedReflectedParameter[] {
  const out: AnalyzedReflectedParameter[] = [];
  for (const p of reflections) {
    const gadget = gadgetFor(p);
    const annotated = gadget ? { ...p, gadget } : p;
    if (annotated.severity !== "low" || opts.logLow || (gadget && opts.logGadgets)) {
      out.push(annotated);
    }
  }
  return out;
}
