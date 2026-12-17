import type { RequestParameter } from "#core/types";
import { rewrap, unwrap } from "#utils/wrapped";
import { randomValue } from "#utils/text";

// What a browser leaves raw in a query string. A reflection of the raw query carries only
// these, or a char the server decoded (docs/reflection-gap-plan.md, Q18). "'" is not one: it is
// in the WHATWG special-query percent-encode set, and Caido's proxy encodes it too.
const RAW_QUERY_CHARS = new Set([
  "!",
  "$",
  "(",
  ")",
  "*",
  ",",
  ";",
  ":",
  "@",
  "{",
  "}",
  "|",
  "\\",
  "^",
  "/",
  "?",
  "`",
]);

// encodeURIComponent leaves ' ! ( ) * raw: percent-encode whichever of them a browser does.
function percentEncode(c: string): string {
  return encodeURIComponent(c).replace(
    /[!'()*]/g,
    (m) => `%${m.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeAsBrowserQuery(raw: string): string {
  return [...raw].map((c) => (RAW_QUERY_CHARS.has(c) ? c : percentEncode(c))).join("");
}

function isFormPost(spec: any): boolean {
  const ct = spec.getHeader?.("Content-Type")?.[0] ?? "";
  return spec.getMethod?.() === "POST" && ct.includes("application/x-www-form-urlencoded");
}

// Appends `name=value` to the form body of a form POST, else to the query.
export function addPair(spec: any, name: string, value: string): void {
  const pair = `${name}=${value}`;
  if (isFormPost(spec)) {
    const body = spec.getBody?.()?.toText?.() ?? "";
    spec.setBody(body ? `${body}&${pair}` : pair);
    return;
  }
  const query = spec.getQuery?.() ?? "";
  spec.setQuery(query ? `${query}&${pair}` : pair);
}

// `rewrite` gets undefined for a pair with no "=" (`?https://site.example/`). `every` rewrites
// each pair of that name, not just the first.
function rewriteIn(
  raw: string,
  name: string,
  rewrite: (value: string | undefined) => string,
  every = false,
): string | undefined {
  let done = false;
  const pairs = raw.split("&").map((pair) => {
    const eq = pair.indexOf("=");
    if ((done && !every) || (eq === -1 ? pair : pair.slice(0, eq)) !== name) {
      return pair;
    }
    done = true;
    return rewrite(eq === -1 ? undefined : pair.slice(eq + 1));
  });
  return done ? pairs.join("&") : undefined;
}

// Rewrites the first pair named `name` (raw, not decoded) in the query, else the body,
// leaving every other pair byte for byte. `bodyOnly` skips the query.
export function rewritePair(
  spec: any,
  name: string,
  rewrite: (value: string | undefined) => string,
  bodyOnly = false,
): void {
  const query = bodyOnly ? undefined : rewriteIn(spec.getQuery?.() ?? "", name, rewrite);
  if (query !== undefined) {
    spec.setQuery(query);
    return;
  }
  const body = spec.getBody?.()?.toText?.();
  const rewritten = body ? rewriteIn(body, name, rewrite) : undefined;
  if (rewritten !== undefined) {
    spec.setBody(rewritten);
  }
}

// Header values are transmitted verbatim (not URL-decoded server-side), and Path
// segments are encoded exactly once by mutateParamValue. Pre-encoding the probe char
// here would leave it percent-encoded in the reflection (Header) or double-encoded
// (Path), so the dangerous char never reflects raw and severity is under-reported.
// URL/Body/Cookie are decoded once in transit, so they still need encoding here.
export function encodeForSource(param: RequestParameter, raw: string): string {
  if (param.source === "RawUrl") {
    return encodeAsBrowserQuery(raw);
  }
  // A wrapped value is base64-encoded whole, after the probe is placed in it.
  const skipEncode =
    param.source === "UrlB64" ||
    param.source === "BodyB64" ||
    param.source === "BodyJson" ||
    param.source === "BodyJsonRaw" ||
    param.source === "UrlJson" ||
    param.source === "Header" ||
    param.source === "Path";
  return skipEncode ? raw : encodeURIComponent(raw);
}

function setJsonLeaf(json: any, path: string[], value: string): void {
  let target = json;
  for (const seg of path.slice(0, -1)) {
    target = target[/^\d+$/.test(seg) ? parseInt(seg, 10) : seg];
    if (target == null) {
      throw new Error(`JSON path ${path.join(".")} not found`);
    }
  }
  const last = path[path.length - 1]!;
  target[/^\d+$/.test(last) ? parseInt(last, 10) : last] = value;
}

// The raw pair value of a wrapped param with `newValue` placed in its text and wrapped again.
// undefined when the value no longer unwraps the same way.
function rewrappedValue(
  raw: string,
  param: RequestParameter,
  newValue: string,
): string | undefined {
  const original = decodeURIComponent(raw);
  const found = unwrap(original);
  if (!found || found.wrapping !== param.wrapping) {
    return undefined;
  }
  let text = newValue;
  if (param.jsonPath?.length) {
    const json = JSON.parse(found.text);
    setJsonLeaf(json, param.jsonPath, newValue);
    text = JSON.stringify(json);
  }
  return encodeURIComponent(rewrap(found.wrapping, original, text));
}

// Puts `text` as it is in place of a Path param's segment (key `path:<index>:...`, counting
// non-empty segments). Raw, so a "/" in it adds a segment: "/" + marker makes "//marker".
export function setPathSegment(requestSpec: any, param: RequestParameter, text: string): void {
  const segIdx = parseInt(param.key.split(":")[1] ?? "", 10);
  const segments = String(requestSpec.getPath?.() || "").split("/");
  let realIdx = 0;
  for (let j = 0; j < segments.length; j++) {
    if (segments[j] === "") {
      continue;
    }
    if (realIdx === segIdx) {
      segments[j] = text;
      break;
    }
    realIdx++;
  }
  requestSpec.setPath?.(segments.join("/"));
}

// Mutate a specific parameter value in a RequestSpec (URL query, JSON body, or form body)
export const mutateParamValue = (
  requestSpec: any,
  param: RequestParameter,
  newValue: string,
  sdk: { console: { log: (msg: string) => void } },
) => {
  // A server that takes only values of its own shape gets the probe after that value.
  if (param.valuePrefix) {
    newValue = encodeForSource(param, param.valuePrefix) + newValue;
  }
  try {
    if (param.source === "ParamName" && param.parentKey) {
      rewritePair(requestSpec, param.parentKey, (value) =>
        value === undefined ? newValue : `${newValue}=${value}`,
      );
      return;
    }
    if (param.source === "RawUrl" && param.parentKey) {
      const key = param.parentKey;
      rewritePair(requestSpec, key, () => `${key}=${newValue}`);
      return;
    }
    if ((param.source === "UrlB64" || param.source === "BodyB64") && param.parentKey) {
      const key = param.parentKey;
      rewritePair(
        requestSpec,
        key,
        (raw = "") => `${key}=${rewrappedValue(raw, param, newValue) ?? raw}`,
        param.source === "BodyB64",
      );
      return;
    }
    if (param.source === "Cookie") {
      const raw = requestSpec.getHeader?.("Cookie")?.join("; ") ?? "";
      if (!raw) {
        return;
      }
      const parts = raw
        .split(";")
        .map((c: string) => c.trim())
        .filter(Boolean);
      let mutated = false;
      const updated = parts.map((p: string) => {
        const eq = p.indexOf("=");
        if (eq === -1) {
          return p;
        }
        const k = p.slice(0, eq).trim();
        if (k === param.key) {
          mutated = true;
          return `${k}=${newValue}`;
        }
        return p;
      });
      if (mutated) {
        requestSpec.setHeader?.("Cookie", updated.join("; "));
      }
      return;
    }
    // Only the probed pair changes: every other byte of the query or form is sent as it was
    // (a decoded %26 or %20 elsewhere splits a pair or breaks the request). Each pair of a
    // repeated name gets the probe, as a server may read the first or the last.
    if (param.source === "URL") {
      const query = rewriteIn(
        requestSpec.getQuery?.() ?? "",
        param.key,
        () => `${param.key}=${newValue}`,
        true,
      );
      if (query !== undefined) {
        requestSpec.setQuery(query);
      }
      return;
    }
    if (param.source === "UrlJson" && param.parentKey && param.jsonPath?.length) {
      const rawQuery = requestSpec.getQuery() || "";
      const pairs = rawQuery.split("&");
      const rebuilt: string[] = [];
      let mutated = false;
      for (const pair of pairs) {
        const eq = pair.indexOf("=");
        if (eq === -1) {
          rebuilt.push(pair);
          continue;
        }
        let key: string;
        try {
          key = decodeURIComponent(pair.slice(0, eq));
        } catch {
          rebuilt.push(pair);
          continue;
        }
        if (key === param.parentKey && !mutated) {
          let decoded: string;
          const rawVal = pair.slice(eq + 1).replace(/\+/g, " ");
          try {
            decoded = decodeURIComponent(rawVal);
          } catch {
            rebuilt.push(pair);
            continue;
          }
          try {
            const json = JSON.parse(decoded);
            setJsonLeaf(json, param.jsonPath, newValue);
            rebuilt.push(`${pair.slice(0, eq)}=${encodeURIComponent(JSON.stringify(json))}`);
            mutated = true;
          } catch {
            rebuilt.push(pair);
          }
        } else {
          rebuilt.push(pair);
        }
      }
      if (mutated) {
        requestSpec.setQuery(rebuilt.join("&"));
      }
      return;
    }
    if (param.source === "BodyJson" && param.parentKey && param.jsonPath?.length) {
      const bodyText = requestSpec.getBody()?.toText();
      if (!bodyText) {
        return;
      }
      const pairs = bodyText.split("&");
      const rebuilt: string[] = [];
      let mutated = false;
      for (const pair of pairs) {
        const eq = pair.indexOf("=");
        if (eq === -1) {
          rebuilt.push(pair);
          continue;
        }
        let key: string;
        try {
          key = decodeURIComponent(pair.slice(0, eq));
        } catch {
          rebuilt.push(pair);
          continue;
        }
        if (key === param.parentKey && !mutated) {
          let decoded: string;
          const rawVal = pair.slice(eq + 1).replace(/\+/g, " ");
          try {
            decoded = decodeURIComponent(rawVal);
          } catch {
            rebuilt.push(pair);
            continue;
          }
          try {
            const json = JSON.parse(decoded);
            setJsonLeaf(json, param.jsonPath, newValue);
            rebuilt.push(`${pair.slice(0, eq)}=${encodeURIComponent(JSON.stringify(json))}`);
            mutated = true;
          } catch {
            rebuilt.push(pair);
          }
        } else {
          rebuilt.push(pair);
        }
      }
      if (mutated) {
        requestSpec.setBody(rebuilt.join("&"));
      }
      return;
    }
    if (param.source === "BodyJsonRaw" && param.jsonPath?.length) {
      const bodyText = requestSpec.getBody()?.toText();
      if (!bodyText) {
        return;
      }
      try {
        const json = JSON.parse(bodyText);
        setJsonLeaf(json, param.jsonPath, newValue);
        requestSpec.setBody(JSON.stringify(json));
      } catch {
        /* leave body unchanged on malformed JSON / missing path */
      }
      return;
    }
    if (param.source === "Body" && requestSpec.getBody()) {
      const bodyText = requestSpec.getBody()?.toText();
      if (!bodyText) {
        return;
      }
      const form = rewriteIn(bodyText, param.key, () => `${param.key}=${newValue}`, true);
      if (form !== undefined) {
        requestSpec.setBody(form);
      }
      return;
    }
    if (param.source === "Header") {
      const headerName = param.key.replace(/^header:/, "");
      requestSpec.setHeader?.(headerName, newValue);
      const buster = param.cacheBuster;
      if (buster) {
        rewritePair(requestSpec, buster, () => `${buster}=${randomValue()}`);
      }
      return;
    }
    if (param.source === "Path") {
      setPathSegment(requestSpec, param, encodeURIComponent(newValue));
    }
  } catch (e) {
    sdk.console.log(`[Reflector++] mutateParamValue error: ${e}`);
  }
};
