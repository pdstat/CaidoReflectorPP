import type { RequestParameter } from "../core/types.js";
import { isScanAborted } from "../net/probeLimiter.js";
import { randomValue } from "../utils/text.js";
import { encodeForSource, mutateParamValue } from "../utils/query.js";

// CRLF injection in a reflected response header (docs/reflection-gap-plan.md, Q12). Detection
// is structural: the probe appends a line break and a header of its own, and the variant
// works when that header comes back as a separate response header. Matching raw CR/LF chars
// in a header value cannot work: a parsed response never holds one.

export interface CrlfVariant {
  // The value the server must see once the source's transport decoding is undone.
  decoded: string;
  // How the variant is written in a URL, for the report.
  label: string;
}

// Tried in order, stopping at the first that injects a header.
export const CRLF_VARIANTS: CrlfVariant[] = [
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
  // A second line break ends the headers and the probe's markup becomes the response body.
  body: boolean;
}

// A request header cannot carry a raw line break: the request itself would split.
function variantsFor(param: RequestParameter): CrlfVariant[] {
  if (param.source !== "Header") return CRLF_VARIANTS;
  return CRLF_VARIANTS.filter((v) => !/[\r\n]/.test(v.decoded));
}

async function send(
  sdk: any, request: any, param: RequestParameter, value: string,
): Promise<any | undefined> {
  const spec = request.toSpec();
  mutateParamValue(spec, param, encodeForSource(param, value), sdk);
  try {
    return (await sdk.requests.send(spec)).response;
  } catch (e) {
    if (isScanAborted(e)) throw e;
    sdk.console.log(`[Reflector++] CRLF probe error for ${param.key}: ${e}`);
    return undefined;
  }
}

export function hasHeader(response: any, name: string): boolean {
  const headers: Record<string, unknown> = response?.getHeaders?.() ?? {};
  const wanted = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === wanted);
}

// The first variant that injects a header, then whether a doubled variant reaches the body.
// A send error stops the ladder: an inconclusive probe is not a filtered variant.
export async function runCrlfLadder(
  sdk: any, request: any, param: RequestParameter,
): Promise<CrlfResult | undefined> {
  const prefix = param.value ?? "";
  for (const variant of variantsFor(param)) {
    const name = `X-Rfl-${randomValue(8)}`;
    sdk.console.log(`[Reflector++] CRLF probe ${variant.label} for ${param.key}`);
    const res = await send(sdk, request, param, `${prefix}${variant.decoded}${name}: 1`);
    if (!res) return undefined;
    if (!hasHeader(res, name)) continue;
    const marker = randomValue(8);
    const v = variant.decoded;
    const bodyRes = await send(sdk, request, param, `${prefix}${v}${v}<b>${marker}</b>`);
    const bodyText: string = bodyRes?.getBody?.()?.toText?.() ?? "";
    return { variant, body: bodyText.includes(`<b>${marker}</b>`) };
  }
  return undefined;
}

export function crlfLabel(result: CrlfResult): string {
  return result.body ? "Response Splitting (CRLF)" : "Response Splitting (CRLF, headers only)";
}
