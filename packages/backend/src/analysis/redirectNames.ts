import type { RedirectPosition, RequestParameter } from "#core/types";
import { safeDecodeURIComponent } from "#utils/decode";
import { pageSchemeOf } from "#utils/http";
import { detectRedirectPosition, type PageScheme } from "#analysis/redirectAnalysis";

// The name of a query pair the request already sends, as a header input: a redirector that
// takes its target from the raw query (`/go?https://site.example/x?k=1`) reads the first
// pair's name, or a pair with no "=" at all, as the URL. Only a name that starts the target,
// or its host, is tested: a redirect that copies the whole query along (a canonical-host or
// trailing-slash redirect) carries every name later in the URL, which leaves nothing.

const PARAM_NAME_KEY = "(param name)";
const REDIRECT_HEADER = /^(location|refresh)$/i;
const LEAVES_SITE = new Set<RedirectPosition>([
  "full-url",
  "scheme",
  "host",
  "host-suffix",
  "subdomain",
  "path-root",
]);
// Shorter names match the start of a URL by chance ("h" in "https://").
const MIN_NAME_LEN = 4;
// What follows the name where the redirect took all of it: its value, the next pair, or the
// rest of the URL. "http" ends inside "https://", so the name is not what the URL is made of.
const NAME_END = /^(?:$|[&=?#/])/;

function startsTarget(
  target: { header: string; value: string },
  name: string,
  scheme: PageScheme,
): boolean {
  const at = target.value.toLowerCase().indexOf(name.toLowerCase());
  if (at < 0 || !NAME_END.test(target.value.slice(at + name.length))) {
    return false;
  }
  return LEAVES_SITE.has(detectRedirectPosition(target.value, name, target.header, scheme));
}

function redirectTargets(response: any): Array<{ header: string; value: string }> {
  const headers: Record<string, string | string[]> = response?.getHeaders?.() ?? {};
  const targets: Array<{ header: string; value: string }> = [];
  for (const [header, raw] of Object.entries(headers)) {
    if (!REDIRECT_HEADER.test(header)) {
      continue;
    }
    for (const value of [raw].flat()) {
      if (typeof value === "string") {
        targets.push({ header, value });
      }
    }
  }
  return targets;
}

interface QuerySpec {
  getQuery?: () => string;
  getMethod?: () => string;
}

function methodOf(spec: QuerySpec | undefined): string {
  return spec?.getMethod?.() ?? "GET";
}

function queryOf(spec: QuerySpec | undefined): string {
  return spec?.getQuery?.() ?? "";
}

// Each distinct name in `query` that starts a redirect target, in query order.
function targetStartingNames(
  query: string,
  targets: Array<{ header: string; value: string }>,
  scheme: PageScheme,
): string[] {
  const names: string[] = [];
  for (const pair of query.split("&")) {
    const eq = pair.indexOf("=");
    const name = eq === -1 ? pair : pair.slice(0, eq);
    if (name.length < MIN_NAME_LEN || names.includes(name)) {
      continue;
    }
    const decoded = safeDecodeURIComponent(name.replace(/\+/g, " "));
    if (targets.some((t) => startsTarget(t, decoded, scheme))) {
      names.push(name);
    }
  }
  return names;
}

export function redirectNameParams(request: any, response: any): RequestParameter[] {
  const spec: QuerySpec | undefined =
    typeof request?.toSpec === "function" ? request.toSpec() : request;
  const query = queryOf(spec);
  const targets = redirectTargets(response);
  if (!query || targets.length === 0) {
    return [];
  }
  const scheme = pageSchemeOf(spec);
  const method = methodOf(spec);
  const code: number = response.getCode?.() ?? 0;
  return targetStartingNames(query, targets, scheme).map((name) => ({
    method,
    code,
    key: PARAM_NAME_KEY,
    value: name,
    source: "ParamName",
    parentKey: name,
  }));
}
