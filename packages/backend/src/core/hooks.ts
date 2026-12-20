/** The host services the engine calls (docs/adr/0023). The integrator supplies every hook. */
export interface EngineHooks {
  /** Writes one line of the scan's log. */
  log: (message: string) => void;
  /**
   * Resolves on a later turn of the host's event loop, so the host can run other queued work
   * before heavy analysis. Awaiting a settled promise resumes in the same turn, which would let
   * a scan analyse a large page's probes back to back and hold the runtime for seconds.
   */
  yieldToHost: () => Promise<void>;
  /** A number in [0, 1), as `Math.random` gives: picks probe markers and values. */
  random: () => number;
  /** Milliseconds since the epoch, as `Date.now` gives: bounds lexer turns, dates cache ages. */
  now: () => number;
}

/** Hooks built on the ECMAScript globals and `setTimeout`, logging to `log`. */
export function standardHooks(log: (message: string) => void): EngineHooks {
  return {
    log,
    yieldToHost: () => new Promise((resolve) => setTimeout(resolve, 0)),
    random: () => Math.random(),
    now: () => Date.now(),
  };
}

/** The scan context that carries the hooks to code that only needs them. */
export type HookSdk = { hooks: EngineHooks };
