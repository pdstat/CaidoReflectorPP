/**
 * Resolves on a later turn of the host's event loop, so Caido's plugin runtime can run other
 * queued work (timers, request completions, other events) before the caller continues.
 *
 * Awaiting a promise that has already settled resumes the caller in the same turn: a scan
 * whose probe responses have all arrived would analyse them back to back and hold the
 * runtime for seconds on a large page. Call this before each piece of heavy analysis.
 */
export function yieldToHost(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
