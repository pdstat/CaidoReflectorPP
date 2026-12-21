import type { SeverityTier, UrlSink } from "#core/types";

import { detectRedirectPosition } from "#analysis/redirectAnalysis";

// Host control in body URL attributes (docs/reflection-gap-plan.md, Q4). The probe value
// `//<marker>.invalid/?` takes over the host from the start of a URL, from a host position
// (`https://VAL`) and from a subdomain position (`https://VAL.example.com`, "/" ends the
// authority). Where it does not, the marker still shows whether the value sits in the
// subdomain or the path, which scores one tier lower.

export type UrlControlPosition = "host" | "subdomain" | "path";

export const URL_CONTROL_PROBE_SUFFIX = ".invalid/?";

const SINK_LABEL: Record<UrlSink, string> = {
  script: "script source",
  "base-script": "base URL, relative scripts follow",
  base: "base URL",
  stylesheet: "stylesheet",
  "form-sensitive": "form target, password or token",
  form: "form target",
  "meta-refresh": "meta refresh",
  frame: "frame source",
  link: "link",
  media: "media/resource",
};

const SINK_TIER: Record<UrlSink, SeverityTier> = {
  script: "critical",
  "base-script": "critical",
  base: "high",
  stylesheet: "high",
  "form-sensitive": "high",
  form: "medium",
  "meta-refresh": "high",
  frame: "medium",
  link: "medium",
  media: "low",
};

const ONE_TIER_LOWER: Record<SeverityTier, SeverityTier> = {
  critical: "high",
  high: "medium",
  medium: "low",
  low: "low",
  info: "info",
};

const POSITION_WORD: Record<UrlControlPosition, string> = {
  host: "Host",
  subdomain: "Subdomain",
  path: "Path",
};

// Browsers read any run of "/" or "\\" after an http(s) scheme, or at the start of a
// protocol-relative URL, as "//". Not every JS runtime's URL does (Caido's keeps "////h" a path).
export function collapseSlashes(url: string): string {
  return url.replace(/^(\s*(?:https?:)?)[\\/]{2,}/i, "$1//");
}

// Where `value` sits in the authority of `url` (after "//" at the start or after
// "http(s)://"): the whole host, or part of it (a subdomain, a label). undefined: anywhere
// else, in the userinfo, or beside whitespace (no host holds it).
export function hostPositionIn(url: string, value: string): "host" | "subdomain" | undefined {
  const offset = url.indexOf(value);
  if (offset < 0 || !value) {
    return undefined;
  }
  const authority = /^\s*(?:https?:)?[\\/]{2,}/i.exec(url);
  if (!authority || offset < authority[0].length) {
    return undefined;
  }
  return hostPositionBetween(
    url.slice(authority[0].length, offset),
    url.slice(offset + value.length),
  );
}

// The host position of a value between `authorityStart` (the authority up to it) and `rest`.
function hostPositionBetween(
  authorityStart: string,
  rest: string,
): "host" | "subdomain" | undefined {
  const before = authorityStart.replace(/^[^/\\?#@]*@/, "");
  const after = /^[^/\\?#]*/.exec(rest)?.[0] ?? "";
  if (/[\s/\\?#@]/.test(before) || /[\s@]/.test(after)) {
    return undefined;
  }
  return !before && /^(?::\d*)?$/.test(after) ? "host" : "subdomain";
}

// A base that keeps the probe URL apart from any real host the page could point at. Its
// scheme is the one the text fallback below reads a URL against too.
const RESOLVE_BASE = "https://base.reflector.invalid/dir/page";

// Where the marker of a `//<marker>.invalid/?` probe ended up in `url`, as a browser
// resolves it. undefined: query, fragment or a position the value cannot steer.
export function urlControlPosition(url: string, marker: string): UrlControlPosition | undefined {
  const host = `${marker}.invalid`.toLowerCase();
  try {
    if (new URL(collapseSlashes(url), RESOLVE_BASE).hostname === host) {
      return "host";
    }
  } catch {
    // Not a valid URL (e.g. an encoded "/" left in the authority): classify the text below.
  }
  const position = detectRedirectPosition(url, marker, "", "https");
  if (position === "subdomain") {
    return "subdomain";
  }
  // A value at the start that does not resolve to the marker host lost its "//": it is a
  // relative path on the page's own origin.
  if (position === "path" || position === "path-root" || position === "full-url") {
    return "path";
  }
  return undefined;
}

export function urlControlLabel(position: UrlControlPosition, sink: UrlSink): string {
  return `URL ${POSITION_WORD[position]} Control (${SINK_LABEL[sink]})`;
}

const LABEL_RE = /^url (host|subdomain|path) control \((.+)\)$/i;

export function parseUrlControlLabel(
  label: string,
): { position: UrlControlPosition; sink: UrlSink } | undefined {
  const match = LABEL_RE.exec(label.trim());
  if (!match?.[1] || !match[2]) {
    return undefined;
  }
  const sinkText = match[2].toLowerCase();
  const sink = (Object.keys(SINK_LABEL) as UrlSink[]).find(
    (sinkKey) => SINK_LABEL[sinkKey].toLowerCase() === sinkText,
  );
  if (!sink) {
    return undefined;
  }
  return { position: match[1].toLowerCase() as UrlControlPosition, sink };
}

// Host control scores the sink's tier; subdomain or path control one tier lower, so a path
// in a script source stays high (a CSPT / same-origin JSONP or upload gadget).
export function urlControlSeverity(label: string): SeverityTier {
  const parsed = parseUrlControlLabel(label);
  if (!parsed) {
    return "low";
  }
  const tier = SINK_TIER[parsed.sink];
  return parsed.position === "host" ? tier : ONE_TIER_LOWER[tier];
}
