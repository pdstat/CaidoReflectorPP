import { RequestParameter } from '../core/types.js';
import { rewrap, unwrap } from './wrapped.js';
import { randomValue } from './text.js';

export const queryToString = (query: { [key: string]: string }) =>
  Object.entries(query).map(([k, v]) => `${k}=${v}`).join('&');

export const parseQueryString = (query: string): { [key: string]: string } => {
  const params: Record<string, string> = {};
  if (!query) return params;
  for (const param of query.split('&')) {
    if (!param) continue;
    const [name, value = ''] = param.split('=');
    if (name) params[decodeURIComponent(name)] = decodeURIComponent(value);
  }
  return params;
};

// What a browser leaves raw in a query string. A reflection of the raw query carries only
// these, or a char the server decoded (docs/reflection-gap-plan.md, Q18). "'" is not one: it is
// in the WHATWG special-query percent-encode set, and Caido's proxy encodes it too.
export const RAW_QUERY_CHARS = new Set([
  '!', '$', '(', ')', '*', ',', ';', ':', '@', '{', '}', '|', '\\', '^', '/', '?', '`',
]);

// encodeURIComponent leaves ' ! ( ) * raw: percent-encode whichever of them a browser does.
function percentEncode(c: string): string {
  return encodeURIComponent(c).replace(/[!'()*]/g, (m) => `%${m.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeAsBrowserQuery(raw: string): string {
  return [...raw].map((c) => (RAW_QUERY_CHARS.has(c) ? c : percentEncode(c))).join('');
}

function isFormPost(spec: any): boolean {
  const ct = spec.getHeader?.('Content-Type')?.[0] ?? '';
  return spec.getMethod?.() === 'POST' && ct.includes('application/x-www-form-urlencoded');
}

// Appends `name=value` to the form body of a form POST, else to the query.
export function addPair(spec: any, name: string, value: string): void {
  const pair = `${name}=${value}`;
  if (isFormPost(spec)) {
    const body = spec.getBody?.()?.toText?.() ?? '';
    spec.setBody(body ? `${body}&${pair}` : pair);
    return;
  }
  const query = spec.getQuery?.() ?? '';
  spec.setQuery(query ? `${query}&${pair}` : pair);
}

function rewriteIn(
  raw: string, name: string, rewrite: (value: string) => string
): string | undefined {
  let done = false;
  const pairs = raw.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (done || eq === -1 || pair.slice(0, eq) !== name) return pair;
    done = true;
    return rewrite(pair.slice(eq + 1));
  });
  return done ? pairs.join('&') : undefined;
}

// Rewrites the first pair named `name` (raw, not decoded) in the query, else the body,
// leaving every other pair byte for byte. `bodyOnly` skips the query.
export function rewritePair(
  spec: any, name: string, rewrite: (value: string) => string, bodyOnly = false
): void {
  const query = bodyOnly ? undefined : rewriteIn(spec.getQuery?.() ?? '', name, rewrite);
  if (query !== undefined) {
    spec.setQuery(query);
    return;
  }
  const body = spec.getBody?.()?.toText?.();
  const rewritten = body ? rewriteIn(body, name, rewrite) : undefined;
  if (rewritten !== undefined) spec.setBody(rewritten);
}

// Header values are transmitted verbatim (not URL-decoded server-side), and Path
// segments are encoded exactly once by mutateParamValue. Pre-encoding the probe char
// here would leave it percent-encoded in the reflection (Header) or double-encoded
// (Path), so the dangerous char never reflects raw and severity is under-reported.
// URL/Body/Cookie are decoded once in transit, so they still need encoding here.
export function encodeForSource(param: RequestParameter, raw: string): string {
  if (param.source === 'RawUrl') return encodeAsBrowserQuery(raw);
  // A wrapped value is base64-encoded whole, after the probe is placed in it.
  const skipEncode = param.source === 'UrlB64' || param.source === 'BodyB64'
    || param.source === 'BodyJson' || param.source === 'BodyJsonRaw'
    || param.source === 'UrlJson' || param.source === 'Header' || param.source === 'Path';
  return skipEncode ? raw : encodeURIComponent(raw);
}

function setJsonLeaf(json: any, path: string[], value: string): void {
  let target = json;
  for (const seg of path.slice(0, -1)) {
    target = target[/^\d+$/.test(seg) ? parseInt(seg, 10) : seg];
    if (target == null) throw new Error(`JSON path ${path.join('.')} not found`);
  }
  const last = path[path.length - 1]!;
  target[/^\d+$/.test(last) ? parseInt(last, 10) : last] = value;
}

// The raw pair value of a wrapped param with `newValue` placed in its text and wrapped again.
// undefined when the value no longer unwraps the same way.
function rewrappedValue(raw: string, param: RequestParameter, newValue: string): string | undefined {
  const original = decodeURIComponent(raw);
  const found = unwrap(original);
  if (!found || found.wrapping !== param.wrapping) return undefined;
  let text = newValue;
  if (param.jsonPath?.length) {
    const json = JSON.parse(found.text);
    setJsonLeaf(json, param.jsonPath, newValue);
    text = JSON.stringify(json);
  }
  return encodeURIComponent(rewrap(found.wrapping, original, text));
}

// Mutate a specific parameter value in a RequestSpec (URL query, JSON body, or form body)
export const mutateParamValue = (
  requestSpec: any,
  param: RequestParameter,
  newValue: string,
  sdk: { console: { log: (msg: string) => void } }
) => {
  try {
    if (param.source === 'ParamName' && param.parentKey) {
      rewritePair(requestSpec, param.parentKey, (value) => `${newValue}=${value}`);
      return;
    }
    if (param.source === 'RawUrl' && param.parentKey) {
      const key = param.parentKey;
      rewritePair(requestSpec, key, () => `${key}=${newValue}`);
      return;
    }
    if ((param.source === 'UrlB64' || param.source === 'BodyB64') && param.parentKey) {
      const key = param.parentKey;
      rewritePair(requestSpec, key, (raw) => `${key}=${rewrappedValue(raw, param, newValue) ?? raw}`,
        param.source === 'BodyB64');
      return;
    }
    if (param.source === 'Cookie') {
      const raw = requestSpec.getHeader?.('Cookie')?.join('; ') ?? '';
      if (!raw) return;
      const parts = raw.split(';').map((c: string) => c.trim()).filter(Boolean);
      let mutated = false;
      const updated = parts.map((p: string) => {
        const eq = p.indexOf('='); if (eq === -1) return p;
        const k = p.slice(0, eq).trim();
        if (k === param.key) { mutated = true; return `${k}=${newValue}`; }
        return p;
      });
      if (mutated) requestSpec.setHeader?.('Cookie', updated.join('; '));
      return;
    }
    if (param.source === 'URL') {
      const query = parseQueryString(requestSpec.getQuery());
      if (param.key in query) {
        query[param.key] = newValue;
        requestSpec.setQuery(queryToString(query));
      }
      return;
    }
    if (param.source === 'UrlJson' && param.parentKey && param.jsonPath?.length) {
      const rawQuery = requestSpec.getQuery() || '';
      const pairs = rawQuery.split('&');
      const rebuilt: string[] = [];
      let mutated = false;
      for (const pair of pairs) {
        const eq = pair.indexOf('=');
        if (eq === -1) { rebuilt.push(pair); continue; }
        let key: string;
        try { key = decodeURIComponent(pair.slice(0, eq)); } catch { rebuilt.push(pair); continue; }
        if (key === param.parentKey && !mutated) {
          let decoded: string;
          const rawVal = pair.slice(eq + 1).replace(/\+/g, ' ');
          try { decoded = decodeURIComponent(rawVal); } catch { rebuilt.push(pair); continue; }
          try {
            const json = JSON.parse(decoded);
            let target = json;
            for (let i = 0; i < param.jsonPath.length - 1; i++) {
              const seg = param.jsonPath[i];
              target = target[/^\d+$/.test(seg) ? parseInt(seg, 10) : seg];
              if (target == null) throw new Error('path not found');
            }
            const last = param.jsonPath[param.jsonPath.length - 1];
            target[/^\d+$/.test(last) ? parseInt(last, 10) : last] = newValue;
            rebuilt.push(
              `${pair.slice(0, eq)}=${encodeURIComponent(JSON.stringify(json))}`
            );
            mutated = true;
          } catch { rebuilt.push(pair); }
        } else {
          rebuilt.push(pair);
        }
      }
      if (mutated) requestSpec.setQuery(rebuilt.join('&'));
      return;
    }
    if (param.source === 'BodyJson' && param.parentKey && param.jsonPath?.length) {
      const bodyText = requestSpec.getBody()?.toText();
      if (!bodyText) return;
      const pairs = bodyText.split('&');
      const rebuilt: string[] = [];
      let mutated = false;
      for (const pair of pairs) {
        const eq = pair.indexOf('=');
        if (eq === -1) { rebuilt.push(pair); continue; }
        let key: string;
        try { key = decodeURIComponent(pair.slice(0, eq)); } catch { rebuilt.push(pair); continue; }
        if (key === param.parentKey && !mutated) {
          let decoded: string;
          const rawVal = pair.slice(eq + 1).replace(/\+/g, ' ');
          try { decoded = decodeURIComponent(rawVal); } catch { rebuilt.push(pair); continue; }
          try {
            const json = JSON.parse(decoded);
            let target = json;
            for (let i = 0; i < param.jsonPath.length - 1; i++) {
              const seg = param.jsonPath[i];
              target = target[/^\d+$/.test(seg) ? parseInt(seg, 10) : seg];
              if (target == null) throw new Error('path not found');
            }
            const last = param.jsonPath[param.jsonPath.length - 1];
            target[/^\d+$/.test(last) ? parseInt(last, 10) : last] = newValue;
            rebuilt.push(
              `${pair.slice(0, eq)}=${encodeURIComponent(JSON.stringify(json))}`
            );
            mutated = true;
          } catch { rebuilt.push(pair); }
        } else {
          rebuilt.push(pair);
        }
      }
      if (mutated) requestSpec.setBody(rebuilt.join('&'));
      return;
    }
    if (param.source === 'BodyJsonRaw' && param.jsonPath?.length) {
      const bodyText = requestSpec.getBody()?.toText();
      if (!bodyText) return;
      try {
        const json = JSON.parse(bodyText);
        let target = json;
        for (let i = 0; i < param.jsonPath.length - 1; i++) {
          const seg = param.jsonPath[i];
          target = target[/^\d+$/.test(seg) ? parseInt(seg, 10) : seg];
          if (target == null) throw new Error('path not found');
        }
        const last = param.jsonPath[param.jsonPath.length - 1];
        target[/^\d+$/.test(last) ? parseInt(last, 10) : last] = newValue;
        requestSpec.setBody(JSON.stringify(json));
      } catch { /* leave body unchanged on malformed JSON / missing path */ }
      return;
    }
    if (param.source === 'Body' && requestSpec.getBody()) {
      const bodyText = requestSpec.getBody()?.toText();
      if (!bodyText) return;
      const form = parseQueryString(bodyText);
      if (param.key in form) {
        form[param.key] = newValue;
        requestSpec.setBody(queryToString(form));
      }
      return;
    }
    if (param.source === 'Header') {
      const headerName = param.key.replace(/^header:/, '');
      requestSpec.setHeader?.(headerName, (param.valuePrefix ?? '') + newValue);
      const buster = param.cacheBuster;
      if (buster) rewritePair(requestSpec, buster, () => `${buster}=${randomValue()}`);
      return;
    }
    if (param.source === 'Path') {
      const parts = param.key.split(':');
      const segIdx = parseInt(parts[1], 10);
      const path = requestSpec.getPath?.() || '';
      const segments = path.split('/');
      let realIdx = 0;
      for (let j = 0; j < segments.length; j++) {
        if (segments[j] === '') continue;
        if (realIdx === segIdx) {
          segments[j] = encodeURIComponent(newValue);
          break;
        }
        realIdx++;
      }
      requestSpec.setPath?.(segments.join('/'));
    }
  } catch (e) {
    sdk.console.log(`[Reflector++] mutateParamValue error: ${e}`);
  }
};
