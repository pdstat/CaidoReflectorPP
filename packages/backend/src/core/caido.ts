import type { RequestSendOptions, RequestSpec } from "caido:utils";
import { standardHooks } from "#core/hooks";
import type { Exchange, HttpRequest, ProbeSpec } from "#core/http";
import type { EngineOptions } from "#core/options";
import type { Scan, ScanSdk } from "#core/scan";
import type { EngineState } from "#core/state";
import { CAIDO_CAPABILITIES, type Transport } from "#core/transport";

// The members of Caido's SDK objects the plugin uses (docs/adr/0021). Caido's own objects
// fit these; index.ts is where the compiler checks that.

export type SendOptions = RequestSendOptions;

export interface CaidoConsole {
  log(message: string): void;
  error(message: string): void;
}

export interface FindingSpec {
  title: string;
  reporter: string;
  request: HttpRequest;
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
 * Every ProbeSpec the plugin sends came from HttpRequest.toSpec(), which in Caido returns
 * a RequestSpec, so the assertion is what the object already is.
 */
async function sendSpec(sdk: PluginSdk, spec: ProbeSpec, options?: SendOptions): Promise<Exchange> {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- see above
  return sdk.requests.send(spec as RequestSpec, options);
}

/** Caido as the engine's transport. Caido's send takes no abort signal: the limiter checks it. */
function caidoTransport(sdk: PluginSdk): Transport {
  return {
    capabilities: CAIDO_CAPABILITIES,
    send: (spec, { timeouts }) => sendSpec(sdk, spec, { timeouts }),
  };
}

/**
 * Builds the SDK handed to a scan's analysis code. Its `requests.send` routes through the
 * state's limiter, so no analysis code can send a probe that bypasses the per-domain limits.
 */
export function scanSdk(
  sdk: PluginSdk,
  scan: Scan,
  options: EngineOptions,
  state: EngineState,
): ScanSdk {
  const transport = caidoTransport(sdk);
  return {
    hooks: standardHooks((message) => {
      sdk.console.log(message);
    }),
    options,
    state,
    requests: { send: (spec) => state.limiter.send(transport, spec, scan) },
    capabilities: transport.capabilities,
    scan,
  };
}
