import type { HttpRequest, HttpResponse } from "#core/http";
import type { AnalyzedReflectedParameter, RequestParameter, SeverityTier } from "#core/types";
import { isScanAborted, type ScanSdk } from "#net/probeLimiter";
import { encodeForSource, mutateParamValue } from "#utils/query";
import { randomValue } from "#utils/text";
import {
  DISPOSITION_LABEL,
  dispositionSeverity,
  dispositionWithBody,
} from "#analysis/responseHeaders";

// Control of the response Content-Type (docs/reflection-gap-plan.md, Q10). A value that sets
// the MIME type turns any body reflection into HTML; one that sets the charset lets
// ISO-2022-JP escape sequences hide markup from the server's encoder; one that only reaches
// the parameters is a gadget.

const HTML_MIME = "text/html";
const ISO_2022_JP = "iso-2022-jp";
const PARAM_SEPARATOR = ";";

export type ContentTypePosition = "mime" | "charset" | "param";

// Where the value sits in the response Content-Type: at the very start (the MIME type),
// starting the charset parameter's value, or elsewhere after the first ";".
export function contentTypePosition(
  contentType: string,
  value: string,
): ContentTypePosition | undefined {
  const lowerType = contentType.toLowerCase();
  const lowerValue = value.toLowerCase();
  if (!lowerValue || !lowerType.includes(lowerValue)) {
    return undefined;
  }
  if (lowerType.trimStart().startsWith(lowerValue)) {
    return "mime";
  }
  const charset = /charset\s*=\s*"?/.exec(lowerType);
  if (charset && lowerType.startsWith(lowerValue, charset.index + charset[0].length)) {
    return "charset";
  }
  const semi = lowerType.indexOf(";");
  return semi !== -1 && lowerType.indexOf(lowerValue, semi) !== -1 ? "param" : undefined;
}

function mimeOf(contentType: string): string {
  const [mime = ""] = contentType.split(";");
  return mime.trim().toLowerCase();
}

function charsetOf(contentType: string): string | undefined {
  return /charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1]?.toLowerCase();
}

function contentTypeOf(response: HttpResponse): string {
  return response.getHeader("Content-Type")?.[0] ?? "";
}

const PROBES: Record<"mime" | "charset", string> = { mime: "text/html", charset: "ISO-2022-JP" };

// Sends text/html (MIME position) or ISO-2022-JP (charset position) as the whole value and
// reports whether the response Content-Type took it. A baseline that is already text/html
// gains nothing from MIME control. A send error is inconclusive.
async function probeContentType(
  sdk: ScanSdk,
  request: HttpRequest,
  param: RequestParameter,
  baselineCt: string,
  position: "mime" | "charset",
): Promise<boolean> {
  if (position === "mime" && mimeOf(baselineCt) === HTML_MIME) {
    return false;
  }
  const spec = request.toSpec();
  mutateParamValue(spec, param, encodeForSource(param, PROBES[position]), sdk);
  sdk.hooks.log(`[Reflector++] Content-Type ${position} probe for ${param.key}`);
  let contentType: string;
  try {
    contentType = contentTypeOf((await sdk.requests.send(spec)).response);
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    sdk.hooks.log(`[Reflector++] Content-Type probe error for ${param.key}: ${String(error)}`);
    return false;
  }
  return position === "mime"
    ? mimeOf(contentType) === HTML_MIME
    : charsetOf(contentType) === ISO_2022_JP;
}

const LABEL = {
  mime: "Content-Type Control (MIME)",
  mimeMarkup: "Content-Type Control (MIME, body markup)",
  charset: "Content-Type Control (charset)",
  charsetBody: "Content-Type Control (charset, body reflection)",
  param: "Content-Type Control (parameters)",
};

export const CONTENT_TYPE_LABEL = /^content-type control \((?:mime|charset|parameters)(?:, .+)?\)$/;

// The Content-Type finding for a reflected value, before the body is taken into account: a
// confirmed MIME or charset probe, else a value in the parameters, or a ";" that can add one.
export async function contentTypeControl(
  sdk: ScanSdk,
  request: HttpRequest,
  param: RequestParameter,
  baselineCt: string,
  chars: string[],
): Promise<string | undefined> {
  const position = contentTypePosition(baselineCt, param.value ?? "");
  if (position === "mime" || position === "charset") {
    if (await probeContentType(sdk, request, param, baselineCt, position)) {
      return LABEL[position];
    }
  }
  if (position === "param" || chars.includes(PARAM_SEPARATOR)) {
    return LABEL.param;
  }
  return undefined;
}

export function contentTypeSeverity(label: string): SeverityTier {
  switch (label) {
    case LABEL.mimeMarkup:
      return "critical";
    case LABEL.mime:
    case LABEL.charsetBody:
      return "high";
    default:
      return "low";
  }
}

type ParamIdentity = {
  name?: string | undefined;
  key?: string | undefined;
  source?: string | undefined;
};

function same(param: RequestParameter, identity: ParamIdentity) {
  return param.key === (identity.name ?? identity.key) && param.source === identity.source;
}

function isHtmlCarrying(contentType: string, body: string, needle: string): boolean {
  return mimeOf(contentType) === HTML_MIME && body.includes(needle);
}

// One request with the Content-Type param set to text/html and every other body-echoed param
// set to `m1<m2`: markup arrives when the response is text/html with a raw `m1<m2` in it. A
// JSON body is the usual case: the body probes never test "<" there, as JSON is not rendered.
const NEEDLE_HALF_LENGTH = 6;

async function markupWithHtmlMime(
  sdk: ScanSdk,
  request: HttpRequest,
  ctParam: RequestParameter,
  others: RequestParameter[],
): Promise<boolean> {
  const needle = `${randomValue(sdk.hooks, NEEDLE_HALF_LENGTH)}<${randomValue(sdk.hooks, NEEDLE_HALF_LENGTH)}`;
  const spec = request.toSpec();
  mutateParamValue(spec, ctParam, encodeForSource(ctParam, PROBES.mime), sdk);
  for (const other of others) {
    mutateParamValue(spec, other, encodeForSource(other, needle), sdk);
  }
  sdk.hooks.log(`[Reflector++] Content-Type markup probe for ${ctParam.key}`);
  try {
    const res = (await sdk.requests.send(spec)).response;
    const body = res.getBody()?.toText() ?? "";
    return isHtmlCarrying(contentTypeOf(res), body, needle);
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    sdk.hooks.log(
      `[Reflector++] Content-Type markup probe error for ${ctParam.key}: ${String(error)}`,
    );
    return false;
  }
}

type MarkupProbe = (ctParam: RequestParameter, others: RequestParameter[]) => Promise<boolean>;

function dispositionGraded(
  reflection: AnalyzedReflectedParameter,
  hasMarkup: boolean,
  isBodyEchoed: boolean,
): AnalyzedReflectedParameter {
  const context = dispositionWithBody(reflection.context, hasMarkup, isBodyEchoed);
  return context === reflection.context
    ? reflection
    : { ...reflection, context, severity: dispositionSeverity(context) };
}

async function contentTypeGradedContext(
  reflection: AnalyzedReflectedParameter,
  echoed: { header: RequestParameter[]; body: RequestParameter[] },
  probeMarkup: MarkupProbe,
): Promise<string | undefined> {
  const ctParam = echoed.header.find((param) => same(param, reflection));
  const others = echoed.body.filter((param) => !same(param, reflection));
  let context: string | undefined;
  if (
    reflection.context === LABEL.mime &&
    ctParam &&
    others.length > 0 &&
    (await probeMarkup(ctParam, others))
  ) {
    context = LABEL.mimeMarkup;
  }
  if (reflection.context === LABEL.charset && others.length > 0) {
    context = LABEL.charsetBody;
  }
  return context;
}

// Header findings graded by what the body of the same response carries. MIME control is
// critical when another param's "<" arrives once the response is text/html; charset control
// is high when another param is echoed in the body. A Content-Disposition type is high when
// a confirmed body reflection delivers "<"; a filename is medium when anything is echoed.
// Without that they keep their header-only label.
export async function applyBodyContext(
  sdk: ScanSdk,
  request: HttpRequest,
  header: AnalyzedReflectedParameter[],
  echoed: { header: RequestParameter[]; body: RequestParameter[] },
  bodyFound: AnalyzedReflectedParameter[],
): Promise<AnalyzedReflectedParameter[]> {
  const hasMarkup = bodyFound.some((found) => found.confirmed && found.aggressive?.includes("<"));
  const out: AnalyzedReflectedParameter[] = [];
  for (const reflection of header) {
    if (DISPOSITION_LABEL.test(reflection.context.toLowerCase())) {
      out.push(dispositionGraded(reflection, hasMarkup, echoed.body.length > 0));
      continue;
    }
    const context = await contentTypeGradedContext(reflection, echoed, (ctParam, others) =>
      markupWithHtmlMime(sdk, request, ctParam, others),
    );
    out.push(
      context ? { ...reflection, context, severity: contentTypeSeverity(context) } : reflection,
    );
  }
  return out;
}
