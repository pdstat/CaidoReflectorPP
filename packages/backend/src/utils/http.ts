import type { PageScheme } from "#analysis/redirectAnalysis";
import { configStore } from "#stores/configStore";

// Build a canonical endpoint string. Some callers may pass a request wrapper that only exposes
// toSpec(); in that case unwrap before reading connection details.
export const buildEndpoint = (obj: any) => {
  let target = obj;
  if (isSpecWrapper(target)) {
    try {
      target = target.toSpec();
    } catch {
      /* ignore */
    }
  }
  const getTls = typeof target.getTls === "function" ? target.getTls() : false;
  const host = typeof target.getHost === "function" ? target.getHost() : "";
  const path = typeof target.getPath === "function" ? target.getPath() : "";
  return (getTls ? "https://" : "http://") + host + path;
};

function isSpecWrapper(target: unknown): boolean {
  const candidate = target as { getTls?: unknown; toSpec?: unknown } | null | undefined;
  return (
    !!candidate && typeof candidate.getTls !== "function" && typeof candidate.toSpec === "function"
  );
}

export const pageSchemeOf = (obj: any): PageScheme =>
  buildEndpoint(obj).startsWith("https://") ? "https" : "http";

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
    return raw.find((value) => value && value.trim() !== "");
  }
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

export const isJsContentType = (rawContentType: string | string[] | undefined): boolean => {
  const base = nonBlankHeaderValue(rawContentType)?.split(";")[0]?.trim().toLowerCase();
  return !!base && JS_CONTENT_TYPES.has(base);
};

const XML_CONTENT_TYPES = new Set<string>([
  "application/xml",
  "text/xml",
  "application/rss+xml",
  "application/atom+xml",
  "application/rdf+xml",
]);

const baseContentType = (raw: string | string[] | undefined): string => {
  const ct = Array.isArray(raw) ? raw.find((v) => v && v.trim() !== "") : raw;
  return (ct ?? "").split(";")[0]!.trim().toLowerCase();
};

// An XML document, read by its own generator (analysis/xmlSse.ts). Whether it is scanned at
// all still follows the content-type list.
export const isXmlContentType = (raw: string | string[] | undefined): boolean =>
  XML_CONTENT_TYPES.has(baseContentType(raw));

// Server-sent events: never rendered, but a line break in a field adds events (Q16).
export const isEventStream = (raw: string | string[] | undefined): boolean =>
  baseContentType(raw) === "text/event-stream";

// Whether a response's body is scanned: an HTML-like or sniffable type, a standalone script
// (behind its toggle) or an event stream.
export const bodyScannable = (
  rawContentType: string | string[] | undefined,
  rawNoSniff: string | string[] | undefined,
): boolean =>
  passesContentTypeGating(rawContentType, rawNoSniff) ||
  (configStore.get("checkJsResponseReflections") && isJsContentType(rawContentType)) ||
  isEventStream(rawContentType);

// Content-type gating (HTML-like or sniffable with missing headers)
export const passesContentTypeGating = (
  rawContentType: string | string[] | undefined,
  rawNoSniff: string | string[] | undefined,
): boolean => {
  const normalizedCT = nonBlankHeaderValue(rawContentType);
  const noSniffContentTypes = configStore.get("noSniffContentTypes");
  const ctValue = normalizedCT?.split(";")[0]?.toLowerCase();
  const htmlLike = !!ctValue && noSniffContentTypes.includes(ctValue);

  const nosniffLower = lowerNoSniff(rawNoSniff);
  const hasNoSniff = !!nosniffLower && nosniffLower.includes("nosniff");
  const missingCtAndNoNoSniff = !normalizedCT && !hasNoSniff;
  return htmlLike || missingCtAndNoNoSniff;
};

function lowerNoSniff(rawNoSniff: string | string[] | undefined): string | undefined {
  if (Array.isArray(rawNoSniff)) {
    return rawNoSniff.join(",").toLowerCase();
  }
  if (typeof rawNoSniff === "string") {
    return rawNoSniff.toLowerCase();
  }
  return undefined;
}
