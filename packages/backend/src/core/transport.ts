import type { Exchange, ProbeSpec } from "#core/http";

/** Per-send timeouts, in milliseconds. */
export interface SendTimeouts {
  connect: number;
  response: number;
  global: number;
}

/** What the engine gives each send: the scan's abort signal and the timeouts. */
export interface TransportSendOptions {
  signal: AbortSignal;
  timeouts: SendTimeouts;
}

/** What a transport can put on the wire, which decides some probes and report advice. */
export interface TransportCapabilities {
  /** The name report advice gives the transport. */
  name: string;
  /** Whether " ' < > in a query reach the server raw, not percent-encoded. */
  sendsRawQueryChars: boolean;
  /** Whether a path starting "//" can be sent over plain HTTP. */
  sendsDoubleSlashPathOverHttp: boolean;
}

/** Sends the engine's probes; every probe goes through the limiter to it. */
export interface Transport {
  capabilities: TransportCapabilities;
  send: (spec: ProbeSpec, options: TransportSendOptions) => Promise<Exchange>;
}

/** Caido's: it percent-encodes " ' < > in a query and answers 502 to "//" over HTTP. */
export const CAIDO_CAPABILITIES: TransportCapabilities = {
  name: "Caido",
  sendsRawQueryChars: false,
  sendsDoubleSlashPathOverHttp: false,
};
