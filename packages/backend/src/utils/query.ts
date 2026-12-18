import type { LogSdk, ParamSource, RequestParameter } from "#core/types";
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

// The request spec members these helpers call. Caido's specs have every one; a member a
// spec lacks leaves that part of the request alone.
interface QuerySpec {
  getMethod?: () => string;
  getHeader?: (name: string) => string[] | undefined;
  setHeader?: (name: string, value: string) => void;
  getQuery?: () => string;
  setQuery?: (query: string) => void;
  getBody?: () => { toText?: () => string } | undefined;
  setBody?: (body: string) => void;
  getPath?: () => string;
  setPath?: (path: string) => void;
}

const POST = "POST";
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";

function isFormPost(spec: QuerySpec): boolean {
  const ct = spec.getHeader?.("Content-Type")?.[0] ?? "";
  return spec.getMethod?.() === POST && ct.includes(FORM_CONTENT_TYPE);
}

function bodyTextOf(spec: QuerySpec): string | undefined {
  return spec.getBody?.()?.toText?.();
}

// Appends `name=value` to the form body of a form POST, else to the query.
export function addPair(spec: QuerySpec, name: string, value: string): void {
  const pair = `${name}=${value}`;
  if (isFormPost(spec)) {
    const body = bodyTextOf(spec) ?? "";
    spec.setBody?.(withPair(body, pair));
    return;
  }
  const query = spec.getQuery?.() ?? "";
  spec.setQuery?.(withPair(query, pair));
}

function withPair(pairs: string, pair: string): string {
  return pairs ? `${pairs}&${pair}` : pair;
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
  spec: QuerySpec,
  name: string,
  rewrite: (value: string | undefined) => string,
  bodyOnly = false,
): void {
  const query = bodyOnly ? undefined : rewriteIn(spec.getQuery?.() ?? "", name, rewrite);
  if (query !== undefined) {
    spec.setQuery?.(query);
    return;
  }
  rewriteBodyPair(spec, name, rewrite);
}

function rewriteBodyPair(
  spec: QuerySpec,
  name: string,
  rewrite: (value: string | undefined) => string,
): void {
  const body = bodyTextOf(spec);
  const rewritten = body ? rewriteIn(body, name, rewrite) : undefined;
  if (rewritten !== undefined) {
    spec.setBody?.(rewritten);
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
  return isExemptFromUriEncoding(param.source) ? raw : encodeURIComponent(raw);
}

// A wrapped value is base64-encoded whole, after the probe is placed in it.
function isExemptFromUriEncoding(source: ParamSource): boolean {
  return (
    source === "UrlB64" ||
    source === "BodyB64" ||
    source === "BodyJson" ||
    source === "BodyJsonRaw" ||
    source === "UrlJson" ||
    source === "Header" ||
    source === "Path"
  );
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function jsonKey(seg: string): string | number {
  return /^\d+$/.test(seg) ? parseInt(seg, 10) : seg;
}

function setJsonLeaf(json: unknown, path: string[], value: string): void {
  let target = json;
  for (const seg of path.slice(0, -1)) {
    target = isObject(target) ? Reflect.get(target, jsonKey(seg)) : undefined;
    if (target === null || target === undefined) {
      throw new Error(`JSON path ${path.join(".")} not found`);
    }
  }
  const last = path.at(-1);
  if (last === undefined || !isObject(target)) {
    throw new TypeError(`JSON path ${path.join(".")} does not end in an object`);
  }
  Reflect.set(target, jsonKey(last), value);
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
    const json: unknown = JSON.parse(found.text);
    setJsonLeaf(json, param.jsonPath, newValue);
    text = JSON.stringify(json);
  }
  return encodeURIComponent(rewrap(found.wrapping, original, text));
}

// Puts `text` as it is in place of a Path param's segment (key `path:<index>:...`, counting
// non-empty segments). Raw, so a "/" in it adds a segment: "/" + marker makes "//marker".
export function setPathSegment(
  requestSpec: QuerySpec,
  param: RequestParameter,
  text: string,
): void {
  const segIdx = parseInt(param.key.split(":")[1] ?? "", 10);
  const segments = (requestSpec.getPath?.() ?? "").split("/");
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

type Mutator = (spec: QuerySpec, param: RequestParameter, value: string) => void;

function mutateParamName(spec: QuerySpec, param: RequestParameter, value: string): void {
  if (param.parentKey) {
    rewritePair(spec, param.parentKey, (pairValue) =>
      pairValue === undefined ? value : `${value}=${pairValue}`,
    );
  }
}

function mutateRawUrl(spec: QuerySpec, param: RequestParameter, value: string): void {
  const key = param.parentKey;
  if (key) {
    rewritePair(spec, key, () => `${key}=${value}`);
  }
}

function mutateWrapped(spec: QuerySpec, param: RequestParameter, value: string): void {
  const key = param.parentKey;
  if (!key) {
    return;
  }
  rewritePair(
    spec,
    key,
    (raw = "") => `${key}=${rewrappedValue(raw, param, value) ?? raw}`,
    param.source === "BodyB64",
  );
}

function isCookieNamed(part: string, name: string): boolean {
  const eqIndex = part.indexOf("=");
  return eqIndex !== -1 && part.slice(0, eqIndex).trim() === name;
}

function rewriteCookie(raw: string, name: string, value: string): string | undefined {
  const parts = raw
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.some((part) => isCookieNamed(part, name))) {
    return undefined;
  }
  return parts.map((part) => (isCookieNamed(part, name) ? `${name}=${value}` : part)).join("; ");
}

function mutateCookie(spec: QuerySpec, param: RequestParameter, value: string): void {
  const raw = spec.getHeader?.("Cookie")?.join("; ") ?? "";
  if (!raw) {
    return;
  }
  const cookie = rewriteCookie(raw, param.key, value);
  if (cookie !== undefined) {
    spec.setHeader?.("Cookie", cookie);
  }
}

// Only the probed pair changes: every other byte of the query or form is sent as it was
// (a decoded %26 or %20 elsewhere splits a pair or breaks the request). Each pair of a
// repeated name gets the probe, as a server may read the first or the last.
function mutateQuery(spec: QuerySpec, param: RequestParameter, value: string): void {
  const query = rewriteIn(spec.getQuery?.() ?? "", param.key, () => `${param.key}=${value}`, true);
  if (query !== undefined) {
    spec.setQuery?.(query);
  }
}

function decodedOrUndefined(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

function withJsonLeaf(
  pair: string,
  eqIndex: number,
  path: string[],
  value: string,
): string | undefined {
  const decoded = decodedOrUndefined(pair.slice(eqIndex + 1).replace(/\+/g, " "));
  if (decoded === undefined) {
    return undefined;
  }
  try {
    const json: unknown = JSON.parse(decoded);
    setJsonLeaf(json, path, value);
    return `${pair.slice(0, eqIndex)}=${encodeURIComponent(JSON.stringify(json))}`;
  } catch {
    return undefined;
  }
}

function jsonPairWithLeaf(
  pair: string,
  parentKey: string,
  path: string[],
  value: string,
): string | undefined {
  const eqIndex = pair.indexOf("=");
  if (eqIndex === -1 || decodedOrUndefined(pair.slice(0, eqIndex)) !== parentKey) {
    return undefined;
  }
  return withJsonLeaf(pair, eqIndex, path, value);
}

// Sets the leaf at `path` in the JSON value of the first pair named `parentKey` that parses.
function rewriteJsonPair(
  raw: string,
  parentKey: string,
  path: string[],
  value: string,
): string | undefined {
  const pairs = raw.split("&");
  for (const [index, pair] of pairs.entries()) {
    const replaced = jsonPairWithLeaf(pair, parentKey, path, value);
    if (replaced !== undefined) {
      pairs[index] = replaced;
      return pairs.join("&");
    }
  }
  return undefined;
}

function mutateUrlJson(spec: QuerySpec, param: RequestParameter, value: string): void {
  if (!param.parentKey || !param.jsonPath?.length) {
    return;
  }
  const query = rewriteJsonPair(spec.getQuery?.() ?? "", param.parentKey, param.jsonPath, value);
  if (query !== undefined) {
    spec.setQuery?.(query);
  }
}

function mutateBodyJson(spec: QuerySpec, param: RequestParameter, value: string): void {
  if (!param.parentKey || !param.jsonPath?.length) {
    return;
  }
  const bodyText = bodyTextOf(spec);
  if (!bodyText) {
    return;
  }
  const body = rewriteJsonPair(bodyText, param.parentKey, param.jsonPath, value);
  if (body !== undefined) {
    spec.setBody?.(body);
  }
}

function mutateBodyJsonRaw(spec: QuerySpec, param: RequestParameter, value: string): void {
  if (!param.jsonPath?.length) {
    return;
  }
  const bodyText = bodyTextOf(spec);
  if (!bodyText) {
    return;
  }
  try {
    const json: unknown = JSON.parse(bodyText);
    setJsonLeaf(json, param.jsonPath, value);
    spec.setBody?.(JSON.stringify(json));
  } catch {
    /* leave body unchanged on malformed JSON / missing path */
  }
}

function mutateBody(spec: QuerySpec, param: RequestParameter, value: string): void {
  const bodyText = bodyTextOf(spec);
  if (!bodyText) {
    return;
  }
  const form = rewriteIn(bodyText, param.key, () => `${param.key}=${value}`, true);
  if (form !== undefined) {
    spec.setBody?.(form);
  }
}

function mutateHeader(spec: QuerySpec, param: RequestParameter, value: string): void {
  spec.setHeader?.(param.key.replace(/^header:/, ""), value);
  const buster = param.cacheBuster;
  if (buster) {
    rewritePair(spec, buster, () => `${buster}=${randomValue()}`);
  }
}

function mutatePath(spec: QuerySpec, param: RequestParameter, value: string): void {
  setPathSegment(spec, param, encodeURIComponent(value));
}

function mutatorFor(source: ParamSource): Mutator | undefined {
  const mutators = new Map<ParamSource, Mutator>([
    ["ParamName", mutateParamName],
    ["RawUrl", mutateRawUrl],
    ["UrlB64", mutateWrapped],
    ["BodyB64", mutateWrapped],
    ["Cookie", mutateCookie],
    ["URL", mutateQuery],
    ["UrlJson", mutateUrlJson],
    ["BodyJson", mutateBodyJson],
    ["BodyJsonRaw", mutateBodyJsonRaw],
    ["Body", mutateBody],
    ["Header", mutateHeader],
    ["Path", mutatePath],
  ]);
  return mutators.get(source);
}

// Mutate a specific parameter value in a RequestSpec (URL query, JSON body, or form body)
export function mutateParamValue(
  requestSpec: QuerySpec,
  param: RequestParameter,
  newValue: string,
  sdk: LogSdk,
): void {
  // A server that takes only values of its own shape gets the probe after that value.
  if (param.valuePrefix) {
    newValue = encodeForSource(param, param.valuePrefix) + newValue;
  }
  try {
    mutatorFor(param.source)?.(requestSpec, param, newValue);
  } catch (e) {
    sdk.console.log(`[Reflector++] mutateParamValue error: ${e}`);
  }
}
