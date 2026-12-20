import type { EngineHooks } from "#core/hooks";
import type { Exchange, ProbeSpec } from "#core/http";
import type { EngineOptions } from "#core/options";
import type { EngineState } from "#core/state";

/** Writes one line of a scan's log. */
export type Log = (message: string) => void;

/** One scan: its place in the probe queues, its log, and how it ends early. */
export interface Scan {
  readonly id: number;
  readonly startedAt: number;
  readonly log: Log;
  // Run by the scan's owner when the scan is aborted, to undo state it recorded as if
  // the scan would finish (e.g. params marked as tested).
  readonly onAbort: Array<() => void>;
  firstDispatchAt?: number;
  abortReason?: string;
}

/** The rejection of every send of a scan that was aborted. */
export class ScanAbortedError extends Error {
  constructor(readonly reason: string) {
    super(`Scan aborted: ${reason}`);
    this.name = "ScanAbortedError";
  }
}

export function isScanAborted(error: unknown): error is ScanAbortedError {
  return error instanceof ScanAbortedError;
}

/** What a scan's analysis code uses: the hooks, the options, the state, and probes. */
export interface ScanSdk {
  hooks: EngineHooks;
  options: EngineOptions;
  state: EngineState;
  requests: { send: (spec: ProbeSpec) => Promise<Exchange> };
  scan: Scan;
}
