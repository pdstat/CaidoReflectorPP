import type { TrackedParam } from "#stores/trackedParam";
import { BaseTrackedParamStore } from "#stores/baseTrackedParamStore";

/**
 * Params that errored while being probed. Value-insensitive: once a param errors, it is skipped
 * whatever its value, so a flaky or probe-rejecting endpoint is not retried on every new value.
 */
export class ErrorParamsStore extends BaseTrackedParamStore {
  paramErrored(endpoint: string, candidate: TrackedParam): boolean {
    return this.has(endpoint, candidate, false);
  }

  addParam(endpoint: string, reqParam: TrackedParam): void {
    this.add(endpoint, reqParam, false);
  }
}
