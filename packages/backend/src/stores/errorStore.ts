import type { TrackedParam } from "#stores/trackedParam";
import { BaseTrackedParamStore } from "#stores/baseTrackedParamStore";

const errorParamsStore = class ErrorParamsStore extends BaseTrackedParamStore {
  private static instance: ErrorParamsStore | undefined;

  private constructor() {
    super();
  }

  static get(): ErrorParamsStore {
    if (!this.instance) {
      this.instance = new ErrorParamsStore();
    }
    return this.instance;
  }

  static reset(): void {
    this.instance = undefined;
  }

  // Value-insensitive: once a param errors during probing, skip it regardless
  // of value, so a flaky or probe-rejecting endpoint is not retried on every
  // new value.
  paramErrored(endpoint: string, candidate: TrackedParam): boolean {
    return this.has(endpoint, candidate, false);
  }

  addParam(endpoint: string, reqParam: TrackedParam): void {
    this.add(endpoint, reqParam, false);
  }
};

export { errorParamsStore };
