import { createEngineState, type EngineState } from "@pdstat/reflector-core/core/state";
import type { LimitSettings } from "@pdstat/reflector-core/net/probeLimiter";
import { configStore } from "#stores/configStore";

// The user's probe limits, read before each dispatch.
function configLimits(): LimitSettings {
  return {
    concurrency: configStore.get("probeConcurrency"),
    rps: configStore.get("probeRatePerSecond"),
  };
}

let state = createEngineState(configLimits);

/** The plugin's one engine state, kept for the life of the plugin. */
export const engineStateStore = {
  get(): EngineState {
    return state;
  },
  /** Forgets everything; tests start from an empty state. */
  reset(): void {
    state = createEngineState(configLimits);
  },
};
