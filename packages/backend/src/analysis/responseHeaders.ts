import type { GadgetType, SeverityTier } from "#core/types";

// Response headers beyond Location, Set-Cookie, CSP and CORS (docs/reflection-gap-plan.md,
// Q11): Content-Disposition control, Link injection, reporting endpoints, and the headers
// whose control is only a gadget.

const ALLOW_ORIGIN_HEADER = "access-control-allow-origin";

export type DispositionPosition = "type" | "filename";

// A value that starts the header sets the disposition type (inline renders the body); one
// in filename/filename* sets the saved name and extension (reflected file download).
export function dispositionPosition(
  header: string,
  value: string,
): DispositionPosition | undefined {
  const lowerHeader = header.toLowerCase();
  const lowerValue = value.toLowerCase();
  if (!lowerValue || !lowerHeader.includes(lowerValue)) {
    return undefined;
  }
  if (lowerHeader.trimStart().startsWith(lowerValue)) {
    return "type";
  }
  const name = /filename\*?\s*=\s*(?:utf-8'[^']*')?"?/.exec(lowerHeader);
  return name && lowerHeader.indexOf(lowerValue, name.index) !== -1 ? "filename" : undefined;
}

const LABEL = {
  type: "Content-Disposition Control (type)",
  typeMarkup: "Content-Disposition Control (type, body markup)",
  filename: "Content-Disposition Control (filename)",
  filenameBody: "Content-Disposition Control (filename, body reflection)",
};

export const DISPOSITION_LABEL = /^content-disposition control \((?:type|filename)(?:, .+)?\)$/;

export function dispositionLabel(position: DispositionPosition): string {
  return LABEL[position];
}

export function dispositionSeverity(label: string): SeverityTier {
  if (label === LABEL.typeMarkup) {
    return "high";
  }
  if (label === LABEL.filenameBody) {
    return "medium";
  }
  return "low";
}

// The type turns a download into a rendered page: high when the body carries markup. The
// filename picks the saved file's extension: medium when the body echoes a value.
export function dispositionWithBody(
  label: string,
  hasBodyMarkup: boolean,
  isBodyEchoed: boolean,
): string {
  if (label === LABEL.type && hasBodyMarkup) {
    return LABEL.typeMarkup;
  }
  if (label === LABEL.filename && isBodyEchoed) {
    return LABEL.filenameBody;
  }
  return label;
}

export function dispositionGadget(label: string): GadgetType | undefined {
  if (label === LABEL.type) {
    return "content-disposition";
  }
  if (label === LABEL.filename) {
    return "rfd";
  }
  return undefined;
}

// Reporting endpoints: an attacker URL receives the page's CSP, crash and network reports.
export const REPORTING_HEADERS = ["reporting-endpoints", "report-to", "nel"];

// A Link header can add a preload, stylesheet or other link when "<", ">" or "," survive.
export const LINK_BREAKOUT = ["<", ">", ","];

const CORS_LISTS = [
  "access-control-allow-headers",
  "access-control-allow-methods",
  "access-control-expose-headers",
];

const HEADER_GADGETS: Array<[string[], GadgetType]> = [
  [["service-worker-allowed"], "sw-scope"],
  [
    [
      "x-frame-options",
      "cross-origin-opener-policy",
      "cross-origin-resource-policy",
      "cross-origin-embedder-policy",
      "permissions-policy",
    ],
    "isolation-weaken",
  ],
  [["clear-site-data"], "clear-site-data"],
  [["cache-control", "vary", "surrogate-control"], "cache-control"],
  [["sourcemap", "x-sourcemap"], "sourcemap"],
  [["timing-allow-origin"], "timing-allow-origin"],
  [["link"], "link-header"],
];

// The gadget for a low response-header reflection, by the headers it lands in. The CORS
// allow lists count only alongside a reflected Access-Control-Allow-Origin.
export function responseHeaderGadget(headers: string[]): GadgetType | undefined {
  const names = new Set(headers.map((header) => header.toLowerCase()));
  for (const [list, gadget] of HEADER_GADGETS) {
    if (list.some((header) => names.has(header))) {
      return gadget;
    }
  }
  if (names.has(ALLOW_ORIGIN_HEADER) && CORS_LISTS.some((header) => names.has(header))) {
    return "cors-allow-list";
  }
  return undefined;
}
