// The request and response members the engine uses (docs/adr/0021). Caido's objects fit them
// as they are; other hosts build them with plain data.

export interface HttpBody {
  toText(): string;
}

interface RequestView {
  getHost(): string;
  getPort(): number;
  getTls(): boolean;
  getMethod(): string;
  getPath(): string;
  getQuery(): string;
  getUrl(): string;
  getHeaders(): Record<string, string[]>;
  getHeader(name: string): string[] | undefined;
  getBody(): HttpBody | undefined;
}

/** A request the engine can copy into a probe. */
export interface HttpRequest extends RequestView {
  toSpec(): ProbeSpec;
}

/** A copy of a request that a probe changes before it is sent. */
export interface ProbeSpec extends RequestView {
  setQuery(query: string): void;
  setPath(path: string): void;
  setBody(body: string): void;
  setHeader(name: string, value: string): void;
}

export interface HttpResponse {
  getCode(): number;
  getHeaders(): Record<string, string[]>;
  getHeader(name: string): string[] | undefined;
  getBody(): HttpBody | undefined;
}

export interface Exchange {
  request: HttpRequest;
  response: HttpResponse;
}
