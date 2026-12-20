import { createEngineState, type EngineState } from "#core/state";

let state = createEngineState();

/** The plugin's one engine state, kept for the life of the plugin. */
export const engineStateStore = {
  get(): EngineState {
    return state;
  },
  /** Forgets everything; tests start from an empty state. */
  reset(): void {
    state = createEngineState();
  },
};
