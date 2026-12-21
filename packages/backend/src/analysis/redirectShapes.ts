import type { RequestParameter } from "#core/types";

const DOUBLE_SLASH = "//";
const SLASH = "/";

// Values a redirect may accept when it refused the plain probe: a server that checks the
// target before it redirects (is it a URL, is it relative, does it start with our origin)
// refuses a canary followed by test chars, but can take one of these. Each carries the bare
// canary as a host, so where it lands in Location says how far the target leaves the site.
//
// `end` closes the probed span: the host's own ".invalid", so the canary reads as a host and
// not a subdomain of what follows it. `raw` puts the value in a path as it is, so its "/"
// makes the path start "//". `test` is the value to report as the test: the shape with an
// attacker's host in place of the canary's.

export interface RedirectShape {
  value: string;
  end: string;
  test: string;
  raw?: boolean;
}

const ORIGIN = /^(https?:\/\/)([^/?#\\@]+)/i;
// A value this short with no "/" or ":" is not a target: it matched part of the redirect
// URL by chance (the "1" in "/page1/").
const MIN_TARGET_LEN = 4;

// The site the redirect is on: its scheme picks the single-slash form, and its host goes into
// the values that must still name it.
export interface RedirectSite {
  https: boolean;
  host: string;
  // Whether the transport can send this site a path starting "//".
  canSendDoubleSlashPath: boolean;
}

// The redirect targets that name the canary's host, in the order they are tried.
function targetValues(original: string, host: string, site: RedirectSite): string[] {
  const isRelative = original.startsWith(SLASH) && !original.startsWith(DOUBLE_SLASH);
  // A scheme and one "/" names a host when the scheme is not the page's own ("http:/host" on
  // an https page): a filter that looks for "://" or "//" lets it through.
  const otherScheme = site.https ? "http:" : "https:";
  return isRelative
    ? [
        `//${host}`,
        `/\\${host}`,
        `https://${host}`,
        `${otherScheme}/${host}`,
        `https://${host}?${site.host}`,
      ]
    : [`https://${host}`, `//${host}`, `${otherScheme}/${host}`];
}

export function redirectShapes(
  param: RequestParameter,
  original: string,
  canary: string,
  site: RedirectSite,
): RedirectShape[] {
  // A redirect that copies the path along (an added trailing "/") leaves the site when the
  // path starts "//". The canary has no dot: a server that skips paths with an extension
  // ("/style.css") still redirects it, so the test's dot is percent-encoded: the browser
  // decodes it in the host.
  if (param.source === "Path") {
    return site.canSendDoubleSlashPath
      ? [{ value: `/${canary}`, end: canary, test: "/evil%2ecom", raw: true }]
      : [];
  }
  if (original.length < MIN_TARGET_LEN && !/[/:]/.test(original)) {
    return [];
  }
  const host = `${canary}.invalid/`;
  const values = targetValues(original, host, site);
  const origin = ORIGIN.exec(original);
  if (origin) {
    const [whole, scheme, own] = origin;
    // A check on the host after the last "@" reads the site's own; a browser reads "\" as
    // the end of the host, so it goes to the canary's.
    values.push(
      `${whole}.${host}`,
      `${whole}@${host}`,
      `${String(scheme)}${canary}.invalid\\@${String(own)}/`,
    );
  }
  return values.map((value) => ({
    value,
    end: ".invalid",
    test: value.replace(`${canary}.invalid`, "evil.com"),
  }));
}
