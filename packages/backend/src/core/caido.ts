import type { RequestSendOptions, RequestSpec } from "caido:utils";

// The members of Caido's SDK objects the plugin uses (docs/adr/0021). Caido's own objects
// fit these; index.ts is where the compiler checks that.

export type SendOptions = RequestSendOptions;

export interface CaidoBody {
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
  getBody(): CaidoBody | undefined;
}

/** A request the plugin can copy into a probe. */
export interface CaidoRequest extends RequestView {
  toSpec(): ProbeSpec;
}

/** A copy of a request that a probe changes before it is sent. */
export interface ProbeSpec extends RequestView {
  setQuery(query: string): void;
  setPath(path: string): void;
  setBody(body: string): void;
  setHeader(name: string, value: string): void;
}

export interface CaidoResponse {
  getCode(): number;
  getHeaders(): Record<string, string[]>;
  getHeader(name: string): string[] | undefined;
  getBody(): CaidoBody | undefined;
}

export interface Exchange {
  request: CaidoRequest;
  response: CaidoResponse;
}

export interface CaidoConsole {
  log(message: string): void;
  error(message: string): void;
}

export interface FindingSpec {
  title: string;
  reporter: string;
  request: CaidoRequest;
  description?: string | undefined;
  dedupeKey?: string | undefined;
}

/** The plugin's view of Caido's SDK, as the intercept handler receives it. */
export interface PluginSdk {
  console: CaidoConsole;
  requests: {
    send(spec: RequestSpec, options?: SendOptions): Promise<Exchange>;
  };
  findings: { create(spec: FindingSpec): Promise<unknown> };
}

/**
 * Sends a probe through Caido.
 *
 * Every ProbeSpec the plugin sends came from CaidoRequest.toSpec(), which in Caido returns
 * a RequestSpec, so the assertion is what the object already is.
 */
export async function sendSpec(
  sdk: PluginSdk,
  spec: ProbeSpec,
  options?: SendOptions,
): Promise<Exchange> {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- see above
  return sdk.requests.send(spec as RequestSpec, options);
}
