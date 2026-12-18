import type { CaidoBody, CaidoRequest, CaidoResponse, Exchange, ProbeSpec } from "#core/caido";
import type { Scan, ScanSdk } from "#net/probeLimiter";

// Test stand-ins for Caido's SDK objects (docs/adr/0021). Each is a full implementation of
// its interface; pass overrides to replace single members.

export type FakeHeaders = Record<string, string | string[]>;

export interface FakeRequestInit {
  url?: string;
  method?: string;
  headers?: FakeHeaders;
  body?: string;
}

export interface FakeResponseInit {
  code?: number;
  headers?: FakeHeaders;
  body?: string;
}

const DEFAULT_URL = "https://example.com/";

export function fakeBody(text: string): CaidoBody {
  return { toText: () => text };
}

function headerMap(headers: FakeHeaders = {}): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    map[name] = Array.isArray(value) ? value : [value];
  }
  return map;
}

function headerLookup(map: Record<string, string[]>, name: string): string[] | undefined {
  const lower = name.toLowerCase();
  const key = Object.keys(map).find((candidate) => candidate.toLowerCase() === lower);
  return key === undefined ? undefined : map[key];
}

function bodyOf(text: string | undefined): CaidoBody | undefined {
  return text === undefined ? undefined : fakeBody(text);
}

/** A probe spec over mutable state; its setters change what its getters return. */
export function fakeSpec(
  init: FakeRequestInit = {},
  overrides: Partial<ProbeSpec> = {},
): ProbeSpec {
  const url = new URL(init.url ?? DEFAULT_URL);
  const headers = headerMap(init.headers);
  let { pathname: path } = url;
  let query = url.search.slice(1);
  let body = init.body;
  const isTls = url.protocol === "https:";
  const defaultPort = isTls ? 443 : 80;
  const spec: ProbeSpec = {
    getHost: () => url.hostname,
    getPort: () => (url.port === "" ? defaultPort : Number(url.port)),
    getTls: () => isTls,
    getMethod: () => init.method ?? "GET",
    getPath: () => path,
    getQuery: () => query,
    getUrl: () => (query === "" ? `${url.origin}${path}` : `${url.origin}${path}?${query}`),
    getHeaders: () => headers,
    getHeader: (name) => headerLookup(headers, name),
    getBody: () => bodyOf(body),
    setQuery: (value) => {
      query = value;
    },
    setPath: (value) => {
      path = value;
    },
    setBody: (value) => {
      body = value;
    },
    setHeader: (name, value) => {
      const existing = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
      headers[existing ?? name] = [value];
    },
  };
  return { ...spec, ...overrides };
}

/** A request whose toSpec() returns a fresh fakeSpec of the same message each call. */
export function fakeRequest(
  init: FakeRequestInit = {},
  overrides: Partial<CaidoRequest> = {},
): CaidoRequest {
  const view = fakeSpec(init);
  const request: CaidoRequest = {
    getHost: () => view.getHost(),
    getPort: () => view.getPort(),
    getTls: () => view.getTls(),
    getMethod: () => view.getMethod(),
    getPath: () => view.getPath(),
    getQuery: () => view.getQuery(),
    getUrl: () => view.getUrl(),
    getHeaders: () => view.getHeaders(),
    getHeader: (name) => view.getHeader(name),
    getBody: () => view.getBody(),
    toSpec: () => fakeSpec(init),
  };
  return { ...request, ...overrides };
}

export function fakeResponse(
  init: FakeResponseInit = {},
  overrides: Partial<CaidoResponse> = {},
): CaidoResponse {
  const headers = headerMap(init.headers);
  const response: CaidoResponse = {
    getCode: () => init.code ?? 200,
    getHeaders: () => headers,
    getHeader: (name) => headerLookup(headers, name),
    getBody: () => bodyOf(init.body),
  };
  return { ...response, ...overrides };
}

/** The exchange a probe send resolves to: the probe's request and the response. */
export function fakeExchange(
  response: CaidoResponse,
  request: CaidoRequest = fakeRequest(),
): Exchange {
  return { request, response };
}

/** A scan that has not been aborted, as ProbeLimiter.beginScan creates one. */
export function fakeScan(log: (message: string) => void = () => undefined): Scan {
  return { id: 1, startedAt: 0, log, onAbort: [] };
}

/** A scan SDK whose probes go straight to `send`, with no limiter. */
export function fakeScanSdk(
  send: (spec: ProbeSpec) => Promise<Exchange>,
  log: (message: string) => void = () => undefined,
): ScanSdk {
  return { console: { log }, requests: { send }, scan: fakeScan(log) };
}
