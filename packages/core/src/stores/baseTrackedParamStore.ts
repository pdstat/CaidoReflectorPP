import type { TrackedParam } from "#stores/trackedParam";

// A base for stores that track TrackedParam arrays per endpoint. Each store names its
// predicate (e.g. errored) in methods wrapping has() and add().
export abstract class BaseTrackedParamStore {
  protected reqParams: Map<string, TrackedParam[]> = new Map();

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
