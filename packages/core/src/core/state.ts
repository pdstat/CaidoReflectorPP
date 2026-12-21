import type { CspSource, JsonpEntry } from "#analysis/jsonp";
import { ProbeLimiter, type Clock, type LimitSettings } from "#net/probeLimiter";
import { ErrorParamsStore } from "#stores/errorStore";
import { TestedParamStore } from "#stores/paramStore";

/**
 * What the engine remembers across scans (docs/adr/0023), so repeat traffic is not probed
 * again. The integrator keeps one per engine, for as long as the engine runs.
 */
export interface EngineState {
  /** Params the body reflection check probed. */
  bodyParams: TestedParamStore;
  /** Params the response-header reflection check probed. */
  headerParams: TestedParamStore;
  /** Params whose probes errored. */
  erroredParams: ErrorParamsStore;
  /** Endpoints probed for input sources (parameter names, the raw query). */
  inputSourceEndpoints: Set<string>;
  /** Endpoints probed for unkeyed cache headers. */
  cacheEndpoints: Set<string>;
  /** `endpoint|source|key` of each param probed for template evaluation. */
  sstiParams: Set<string>;
  /** The script-src host sources seen, by page origin. */
  cspPolicies: Map<string, CspSource[]>;
  /** The JSONP callbacks found, by `url|param`. */
  jsonpCallbacks: Map<string, JsonpEntry>;
  /** The per-domain probe queues and limits every scan's sends go through. */
  limiter: ProbeLimiter;
}

/** An engine state that remembers nothing yet. The limiter reads `limits` before each
 *  dispatch, so a change applies to probes already queued; `clock` defaults to the host's. */
export function createEngineState(limits: () => LimitSettings, clock?: Clock): EngineState {
  return {
    bodyParams: new TestedParamStore(),
    headerParams: new TestedParamStore(),
    erroredParams: new ErrorParamsStore(),
    inputSourceEndpoints: new Set(),
    cacheEndpoints: new Set(),
    sstiParams: new Set(),
    cspPolicies: new Map(),
    jsonpCallbacks: new Map(),
    limiter: new ProbeLimiter(limits, clock),
  };
}

/** The scan context that carries the engine state to code that reads or records it. */
export type StateSdk = { state: EngineState };
