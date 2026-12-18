import type { TrackedParam } from "#stores/trackedParam";

// A small reusable singleton-style store builder to track TrackedParam arrays per endpoint.
// Each logical store supplies its semantic predicate name (e.g. errored) via wrapping
// methods.
export class BaseTrackedParamStore {
  protected reqParams: Map<string, TrackedParam[]> = new Map();

  protected constructor() {}

  // valueSensitive: when true, the value is part of the identity, so a new
  // value for the same (key, source, method, code) is a distinct entry. The
  // error store uses false so a param that already errored is not retried on
  // every new value.
  protected has(endpoint: string, candidate: TrackedParam, isValueSensitive: boolean): boolean {
    const params = this.reqParams.get(endpoint);
    if (!params) {
      return false;
    }
    return params.some(
      (param) =>
        param.key === candidate.key &&
        param.source === candidate.source &&
        param.method === candidate.method &&
        param.code === candidate.code &&
        (!isValueSensitive || param.value === candidate.value),
    );
  }

  protected add(endpoint: string, reqParam: TrackedParam, isValueSensitive: boolean): void {
    const params = this.reqParams.get(endpoint) || [];
    if (!this.has(endpoint, reqParam, isValueSensitive)) {
      params.push(reqParam);
      this.reqParams.set(endpoint, params);
    }
  }
}
