import type { PageScheme } from "#analysis/redirectAnalysis";
import type { CaidoRequest, ProbeSpec } from "#core/caido";
import { configStore } from "#stores/configStore";

type EndpointSource = CaidoRequest | ProbeSpec | undefined;

/** The request's scheme, host and path. Throws for a missing request, as it always has. */
export function buildEndpoint(target: EndpointSource): string {
  if (target === undefined) {
    throw new TypeError("Cannot build an endpoint without a request");
  }
  return (target.getTls() ? "https://" : "http://") + target.getHost() + target.getPath();
}

const HTTPS_PREFIX = "https://";

export function pageSchemeOf(target: EndpointSource): PageScheme {
  return buildEndpoint(target).startsWith(HTTPS_PREFIX) ? "https" : "http";
}

// Standalone JavaScript responses. Not HTML-sniffable, so passesContentTypeGating
// rejects them, but their body is a prime reflected-XSS context (JSONP callbacks,
// inline config). Gated separately behind the checkJsResponseReflections toggle.
const JS_CONTENT_TYPES = new Set<string>([
  "application/javascript",
  "text/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "text/ecmascript",
]);

/** The first header value that is not blank. */
export function nonBlankHeaderValue(raw: string | string[] | undefined): string | undefined {
  if (Array.isArray(raw)) {
    return raw.find((value) => value && value.trim().length > 0);
  }
  return typeof raw === "string" && raw.trim().length > 0 ? raw : undefined;
}

export function isJsContentType(rawContentType: string | string[] | undefined): boolean {
  const base = nonBlankHeaderValue(rawContentType)?.split(";")[0]?.trim().toLowerCase();
  return !!base && JS_CONTENT_TYPES.has(base);
}

const XML_CONTENT_TYPES = new Set<string>([
  "application/xml",
  "text/xml",
  "application/rss+xml",
  "application/atom+xml",
  "application/rdf+xml",
]);

function baseContentType(raw: string | string[] | undefined): string {
  const contentType = Array.isArray(raw)
    ? raw.find((value) => value && value.trim().length > 0)
    : raw;
  const [base = ""] = (contentType ?? "").split(";");
  return base.trim().toLowerCase();
}

// An XML document, read by its own generator (analysis/xmlSse.ts). Whether it is scanned at
// all still follows the content-type list.
export function isXmlContentType(raw: string | string[] | undefined): boolean {
  return XML_CONTENT_TYPES.has(baseContentType(raw));
}

const EVENT_STREAM_TYPE = "text/event-stream";
const NOSNIFF = "nosniff";

// Server-sent events: never rendered, but a line break in a field adds events (Q16).
export function isEventStream(raw: string | string[] | undefined): boolean {
  return baseContentType(raw) === EVENT_STREAM_TYPE;
}

// Whether a response's body is scanned: an HTML-like or sniffable type, a standalone script
// (behind its toggle) or an event stream.
export function bodyScannable(
  rawContentType: string | string[] | undefined,
  rawNoSniff: string | string[] | undefined,
): boolean {
  return (
    passesContentTypeGating(rawContentType, rawNoSniff) ||
    (configStore.get("checkJsResponseReflections") && isJsContentType(rawContentType)) ||
    isEventStream(rawContentType)
  );
}

// Content-type gating (HTML-like or sniffable with missing headers)
export function passesContentTypeGating(
  rawContentType: string | string[] | undefined,
  rawNoSniff: string | string[] | undefined,
): boolean {
  const normalizedCT = nonBlankHeaderValue(rawContentType);
  const noSniffContentTypes = configStore.get("noSniffContentTypes");
  const ctValue = normalizedCT?.split(";")[0]?.toLowerCase();
  const isHtmlLike = !!ctValue && noSniffContentTypes.includes(ctValue);

  const nosniffLower = lowerNoSniff(rawNoSniff);
  const hasNoSniff = !!nosniffLower && nosniffLower.includes(NOSNIFF);
  const isMissingCtAndNoNoSniff = !normalizedCT && !hasNoSniff;
  return isHtmlLike || isMissingCtAndNoNoSniff;
}

function lowerNoSniff(rawNoSniff: string | string[] | undefined): string | undefined {
  if (Array.isArray(rawNoSniff)) {
    return rawNoSniff.join(",").toLowerCase();
  }
  if (typeof rawNoSniff === "string") {
    return rawNoSniff.toLowerCase();
  }
  return undefined;
}
