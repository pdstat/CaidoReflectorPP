import type { RedirectPosition, SeverityTier } from "#core/types";

const SUBDOMAIN_BREAKOUT_CHARS = ["?", "/", "#", "\\"];

export function getSubdomainBreakoutChars(allowedChars: string[]): string[] {
  return allowedChars.filter((c) => SUBDOMAIN_BREAKOUT_CHARS.includes(c));
}

function extractUrl(headerValue: string, headerName: string): string {
  if (headerName.toLowerCase() === "refresh") {
    const match = headerValue.match(/;\s*url\s*=\s*/i);
    if (match?.index != null) {
      return headerValue.substring(match.index + match[0].length);
    }
  }
  return headerValue;
}

// The scheme of the page the redirect is served on: a URL that names a scheme resolves
// against it.
export type PageScheme = "http" | "https";

export function detectRedirectPosition(
  headerValue: string,
  paramValue: string,
  headerName: string,
  pageScheme: PageScheme,
): RedirectPosition {
  if (!paramValue || !headerValue) {
    return "unknown";
  }

  const url = extractUrl(headerValue, headerName);
  const valueLower = paramValue.toLowerCase();
  const urlLower = url.toLowerCase();

  const idx = urlLower.indexOf(valueLower);
  if (idx === -1) {
    return "unknown";
  }

  const prefix = url.substring(0, idx);
  const suffix = url.substring(idx + paramValue.length);

  if (!prefix.trim()) {
    if (suffix.startsWith("://")) {
      return "scheme";
    }
    return "full-url";
  }

  // A browser reads a backslash as "/" in an http(s) URL, so "/" + backslash + host is as
  // protocol-relative as "//host". An http(s) scheme with fewer slashes names a host only when
  // it is not the page's own: "http:/host" on an https page leaves it, "https:/host" is the
  // path "/host" on the same site.
  const schemeMatch = prefix.match(/^(?:(https?):([/\\]{0,2})|[/\\]{2})/i);
  if (schemeMatch) {
    const [whole, scheme, slashes = ""] = schemeMatch;
    if (scheme?.toLowerCase() === pageScheme && slashes.length < 2) {
      return classifySameSiteRelative(prefix.substring(scheme.length + 1));
    }
    return classifyAuthorityOrPath(prefix.substring(whole.length), suffix);
  }
  return classifyRelative(prefix);
}

// `rest` follows a scheme the page already has ("https:" on an https page): the URL is
// relative to the page, as if the scheme were not there.
function classifySameSiteRelative(rest: string): RedirectPosition {
  if (/^[/\\]?$/.test(rest)) {
    return "path-root";
  }
  const position = classifyRelative(rest.replace(/^\\/, "/"));
  return position === "unknown" ? "path" : position;
}

function classifyRelative(prefix: string): RedirectPosition {
  // Right after the leading "/": a "/" or a backslash in the value makes a protocol-relative "//host".
  if (prefix === "/") {
    return "path-root";
  }
  if (prefix.startsWith("/")) {
    if (prefix.includes("#")) {
      return "fragment";
    }
    if (prefix.includes("?")) {
      return "query";
    }
    return "path";
  }

  if (prefix.includes("#")) {
    return "fragment";
  }
  if (prefix.includes("?")) {
    return "query";
  }
  return "unknown";
}

// `afterAuth` is the text between "//" and the value. A browser ends the authority at the
// first "/", "\", "?" or "#"; only before that is an "@" a user name and the value a host.
// An "@" after the value, still in the authority, makes the value the user name instead
// ("https://VAL%5C@site.com/": an encoded backslash ends nothing).
function classifyAuthorityOrPath(afterAuth: string, suffix: string): RedirectPosition {
  if (/[/\\?#]/.test(afterAuth)) {
    if (afterAuth.includes("#")) {
      return "fragment";
    }
    if (afterAuth.includes("?")) {
      return "query";
    }
    return "path";
  }
  if (/^[^/\\?#]*@/.test(suffix)) {
    return "userinfo";
  }

  if (!afterAuth || afterAuth.endsWith("@")) {
    if (/^\.[a-z0-9]/i.test(suffix)) {
      return "subdomain";
    }
    return "host";
  }

  if (afterAuth.endsWith(":")) {
    return "unknown";
  }
  // The value ends the host ("https://site.comVAL/"): ".attacker.example" makes the host
  // site.com.attacker.example with no breakout char at all.
  if (/^(?:[/?#:\\]|$)/.test(suffix)) {
    return "host-suffix";
  }
  return "subdomain";
}

export function classifyRedirectSeverity(
  position: RedirectPosition | undefined,
  allowedChars: string[],
): SeverityTier {
  switch (position) {
    case "full-url":
    case "host":
    case "host-suffix":
    case "scheme":
      return "high";
    case "subdomain":
      if (getSubdomainBreakoutChars(allowedChars).length > 0) {
        return "high";
      }
      return "medium";
    // A user name before a fixed host: only a char that ends the authority first leaves it.
    case "userinfo":
      return getSubdomainBreakoutChars(allowedChars).length > 0 ? "high" : "low";
    // A path on a fixed host redirects within that site only: a canonical-host, HTTPS or
    // trailing-slash redirect keeps the request's path. Only a leading "/" or "\\" leaves it.
    case "path-root":
      return allowedChars.includes("/") || allowedChars.includes("\\") ? "high" : "low";
    case "path":
    case "query":
    case "fragment":
      return "low";
    case "unknown":
    default:
      if (allowedChars.includes("/") || allowedChars.includes(":")) {
        return "high";
      }
      return "medium";
  }
}
