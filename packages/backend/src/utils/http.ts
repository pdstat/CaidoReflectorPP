import type { PageScheme } from "#analysis/redirectAnalysis";
import type { HttpRequest, ProbeSpec } from "#core/http";
import type { EngineOptions } from "#core/options";

type EndpointSource = HttpRequest | ProbeSpec | undefined;
type HeaderValue = string | string[] | undefined;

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
export function nonBlankHeaderValue(raw: HeaderValue): string | undefined {
  if (Array.isArray(raw)) {
    return raw.find((value) => value && value.trim().length > 0);
  }
  return typeof raw === "string" && raw.trim().length > 0 ? raw : undefined;
}

export function isJsContentType(rawContentType: HeaderValue): boolean {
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

function baseContentType(raw: HeaderValue): string {
  const contentType = Array.isArray(raw)
    ? raw.find((value) => value && value.trim().length > 0)
    : raw;
  const [base = ""] = (contentType ?? "").split(";");
  return base.trim().toLowerCase();
}

// An XML document, read by its own generator (analysis/xmlSse.ts). Whether it is scanned at
// all still follows the content-type list.
export function isXmlContentType(raw: HeaderValue): boolean {
  return XML_CONTENT_TYPES.has(baseContentType(raw));
}

const EVENT_STREAM_TYPE = "text/event-stream";
const NOSNIFF = "nosniff";

// Server-sent events: never rendered, but a line break in a field adds events (Q16).
export function isEventStream(raw: HeaderValue): boolean {
  return baseContentType(raw) === EVENT_STREAM_TYPE;
}

/** The options that decide which content types are scanned. */
export type ContentTypeOptions = Pick<
  EngineOptions,
  "checkJsResponseReflections" | "noSniffContentTypes"
>;

// Whether a response's body is scanned: an HTML-like or sniffable type, a standalone script
// (behind its toggle) or an event stream.
export function bodyScannable(
  rawContentType: HeaderValue,
  rawNoSniff: HeaderValue,
  options: ContentTypeOptions,
): boolean {
  return (
    passesContentTypeGating(rawContentType, rawNoSniff, options.noSniffContentTypes) ||
    (options.checkJsResponseReflections && isJsContentType(rawContentType)) ||
    isEventStream(rawContentType)
  );
}

// Content-type gating (HTML-like or sniffable with missing headers)
export function passesContentTypeGating(
  rawContentType: HeaderValue,
  rawNoSniff: HeaderValue,
  noSniffContentTypes: readonly string[],
): boolean {
  const normalizedCT = nonBlankHeaderValue(rawContentType);
  const ctValue = normalizedCT?.split(";")[0]?.toLowerCase();
  const isHtmlLike = !!ctValue && noSniffContentTypes.includes(ctValue);

  const nosniffLower = lowerNoSniff(rawNoSniff);
  const hasNoSniff = !!nosniffLower && nosniffLower.includes(NOSNIFF);
  const isMissingCtAndNoNoSniff = !normalizedCT && !hasNoSniff;
  return isHtmlLike || isMissingCtAndNoNoSniff;
}

function lowerNoSniff(rawNoSniff: HeaderValue): string | undefined {
  if (Array.isArray(rawNoSniff)) {
    return rawNoSniff.join(",").toLowerCase();
  }
  if (typeof rawNoSniff === "string") {
    return rawNoSniff.toLowerCase();
  }
  return undefined;
}
