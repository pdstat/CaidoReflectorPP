import type { HttpRequest, HttpResponse } from "#core/http";
import { CONTENT_TYPE_OVERRIDE_LABEL } from "#analysis/contextMap";
import type { RequestParameter } from "#core/types";
import { isScanAborted, type ScanSdk } from "#net/probeLimiter";
import { randomValue } from "#utils/text";
import { encodeForSource, mutateParamValue } from "#utils/query";

// CRLF injection in a reflected response header (docs/reflection-gap-plan.md, Q12). Detection
// is structural: the probe appends a line break and a header of its own, and the variant
// works when that header comes back as a separate response header. Matching raw CR/LF chars
// in a header value cannot work: a parsed response never holds one.

const LOCATION_HEADER = "location";

export interface CrlfVariant {
  // The value the server must see once the source's transport decoding is undone.
  decoded: string;
  // How the variant is written in a URL, for the report.
  label: string;
}

// Tried in order, stopping at the first that injects a header.
const CRLF_VARIANTS: CrlfVariant[] = [
  { decoded: "\r\n", label: "%0D%0A" },
  { decoded: "\n", label: "%0A" },
  // U+560D U+560A: servers that keep the low byte of each code unit emit \r \n. The often
  // quoted %E5%98%8A%E5%98%8D has them the other way round and truncates to \n \r.
  { decoded: "\u560D\u560A", label: "%E5%98%8D%E5%98%8A" },
  // U+010A: the same low-byte truncation gives \n.
  { decoded: "\u010A", label: "%C4%8A" },
  // Decoded twice by the server.
  { decoded: "%0D%0A", label: "%250D%250A" },
  // Unescaped by the server.
  { decoded: "\\r\\n", label: "\\r\\n" },
];

export interface CrlfResult {
  variant: CrlfVariant;
  // A second line break ends the headers and the probe's markup becomes a response body a
  // browser renders.
  body: boolean;
  // The body cannot be reached, but it echoes the value with a raw "<" and an injected
  // Content-Type comes after the server's: Chrome uses the last one, so the body renders as
  // HTML.
  isContentTypeOverride?: boolean;
}

// A request header cannot carry a raw line break: the request itself would split.
function variantsFor(param: RequestParameter): CrlfVariant[] {
  if (param.source !== "Header") {
    return CRLF_VARIANTS;
  }
  return CRLF_VARIANTS.filter((variant) => !/[\r\n]/.test(variant.decoded));
}

async function send(
  sdk: ScanSdk,
  request: HttpRequest,
  param: RequestParameter,
  value: string,
): Promise<HttpResponse | undefined> {
  const spec = request.toSpec();
  mutateParamValue(spec, param, encodeForSource(param, value), sdk);
  try {
    return (await sdk.requests.send(spec)).response;
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    sdk.hooks.log(`[Reflector++] CRLF probe error for ${param.key}: ${String(error)}`);
    return undefined;
  }
}

function hasHeader(response: HttpResponse, name: string): boolean {
  const headers = response.getHeaders();
  const wanted = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === wanted);
}

const MARKER_LENGTH = 8;
const FIRST_REDIRECT_STATUS = 300;
const LAST_REDIRECT_STATUS = 399;

function isOutsideRedirectRange(code: number): boolean {
  return code < FIRST_REDIRECT_STATUS || code > LAST_REDIRECT_STATUS;
}

// A browser follows a 3xx with a Location and never renders its body. An empty Location
// (the value opened the header) is not followed, so its body still renders.
function isFollowedRedirect(response: HttpResponse): boolean {
  if (isOutsideRedirectRange(response.getCode())) {
    return false;
  }
  return locationOf(response.getHeaders()).length > 0;
}

function locationOf(headers: Record<string, unknown>): string {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === LOCATION_HEADER);
  return key === undefined ? "" : [headers[key]].flat().join("").trim();
}

// Whether a doubled line break after `prefix` puts markup in a body a browser renders.
async function bodyRendered(
  sdk: ScanSdk,
  request: HttpRequest,
  param: RequestParameter,
  prefix: string,
  lineBreak: string,
): Promise<"rendered" | "redirect" | "absent"> {
  const marker = randomValue(sdk.hooks, MARKER_LENGTH);
  const res = await send(sdk, request, param, `${prefix}${lineBreak}${lineBreak}<b>${marker}</b>`);
  // A split body starts with the markup; a body that echoes the value holds it mid-text.
  const bodyText = res?.getBody()?.toText() ?? "";
  if (!res || !bodyText.trimStart().startsWith(`<b>${marker}</b>`)) {
    return "absent";
  }
  return isFollowedRedirect(res) ? "redirect" : "rendered";
}

const CONTENT_TYPE_HEADER = "content-type";

function isHtmlType(contentType: string): boolean {
  return /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType);
}

// Whether an injected Content-Type turns a non-HTML body that echoes the value into HTML.
// The value carries markup and a Content-Type line: the body must echo the markup raw, and
// the injected type must be the response's last Content-Type, the one Chrome uses.
async function contentTypeOverrides(
  sdk: ScanSdk,
  request: HttpRequest,
  param: RequestParameter,
  lineBreak: string,
): Promise<boolean> {
  const marker = randomValue(sdk.hooks, MARKER_LENGTH);
  const prefix = param.value ?? "";
  const injected = `${prefix}<b>${marker}</b>${lineBreak}Content-Type: text/html;rfl=${marker}`;
  const res = await send(sdk, request, param, injected);
  return res !== undefined && isOverridingResponse(res, marker);
}

function isOverridingResponse(res: HttpResponse, marker: string): boolean {
  if (isFollowedRedirect(res)) {
    return false;
  }
  const bodyText = res.getBody()?.toText() ?? "";
  return (
    isLastTypeInjected(res.getHeader(CONTENT_TYPE_HEADER), marker) &&
    bodyText.includes(`<b>${marker}</b>`)
  );
}

// The injected type comes last, after a served type that is not already HTML.
function isLastTypeInjected(types: string[] | undefined, marker: string): boolean {
  const served = types?.slice(0, -1) ?? [];
  const last = types?.at(-1) ?? "";
  return served.length > 0 && !served.some(isHtmlType) && last.includes(marker);
}

// The first variant that injects a header, then whether a doubled variant reaches the body
// or, failing that, whether an injected Content-Type makes the echoed body HTML.
// A send error stops the ladder: an inconclusive probe is not a filtered variant.
export async function runCrlfLadder(
  sdk: ScanSdk,
  request: HttpRequest,
  param: RequestParameter,
): Promise<CrlfResult | undefined> {
  const prefix = param.value ?? "";
  for (const variant of variantsFor(param)) {
    const name = `X-Rfl-${randomValue(sdk.hooks, MARKER_LENGTH)}`;
    sdk.hooks.log(`[Reflector++] CRLF probe ${variant.label} for ${param.key}`);
    const res = await send(sdk, request, param, `${prefix}${variant.decoded}${name}: 1`);
    if (!res) {
      return undefined;
    }
    if (!hasHeader(res, name)) {
      continue;
    }
    return splitResult(sdk, request, param, variant);
  }
  return undefined;
}

// What a variant that injects a header reaches: the body, a Content-Type override, or only
// headers.
async function splitResult(
  sdk: ScanSdk,
  request: HttpRequest,
  param: RequestParameter,
  variant: CrlfVariant,
): Promise<CrlfResult> {
  const prefix = param.value ?? "";
  let body = await bodyRendered(sdk, request, param, prefix, variant.decoded);
  // A redirect may still be emptied when the value opens its Location: try without the value.
  if (body === "redirect" && prefix) {
    body = await bodyRendered(sdk, request, param, "", variant.decoded);
  }
  if (body === "rendered") {
    return { variant, body: true };
  }
  const isContentTypeOverride = await contentTypeOverrides(sdk, request, param, variant.decoded);
  return { variant, body: false, ...(isContentTypeOverride ? { isContentTypeOverride } : {}) };
}

export function crlfLabel(result: CrlfResult): string {
  if (result.body) {
    return "Response Splitting (CRLF)";
  }
  return result.isContentTypeOverride
    ? CONTENT_TYPE_OVERRIDE_LABEL
    : "Response Splitting (CRLF, headers only)";
}
