import type { HookSdk } from "#core/hooks";

/** What the engine scans and probes (docs/adr/0023). The integrator sets every option. */
export interface EngineOptions {
  /** Meaning probes beyond character survival: scheme ladders, JS sinks, CRLF, cache, SSTI. */
  extendedProbes: boolean;
  /** Scan standalone JavaScript responses (JSONP), not only HTML-like ones. */
  checkJsResponseReflections: boolean;
  /** Scan response headers for reflections. */
  checkResponseHeaderReflections: boolean;
  /** Probe request headers (Referer, User-Agent, custom ones) as parameters. */
  checkRequestHeaderReflections: boolean;
  /** Probe path segments as parameters. */
  checkPathSegmentReflections: boolean;
  /** Content types whose bodies are scanned. A body with no content type is scanned unless
   *  the response sends `X-Content-Type-Options: nosniff`. */
  noSniffContentTypes: readonly string[];
}

/** The options the engine uses when an integrator has no reason to change them. */
export const DEFAULT_ENGINE_OPTIONS: Readonly<EngineOptions> = Object.freeze({
  extendedProbes: true,
  checkJsResponseReflections: true,
  checkResponseHeaderReflections: true,
  checkRequestHeaderReflections: true,
  checkPathSegmentReflections: true,
  noSniffContentTypes: Object.freeze([
    "text/html",
    "application/xhtml+xml",
    "application/xml",
    "text/xml",
    "application/rss+xml",
    "application/atom+xml",
    "image/svg+xml",
    "text/xsl",
    "application/vnd.wap.xhtml+xml",
    "multipart/x-mixed-replace",
    "application/rdf+xml",
    "application/mathml+xml",
    "application/json",
    "text/vtt",
    "text/cache-manifest",
    "model/vnd.usdz+zip",
    "video/mp2t",
    "text/x-component",
  ]),
});

/** The scan context that carries the options to code that only logs and reads them. */
export type OptionsSdk = HookSdk & { options: EngineOptions };
