import { type EngineHooks, standardHooks } from "#core/hooks";
import { type PluginSdk, type SendOptions, sendSpec } from "#core/caido";
import { type HttpResponse, type Exchange, type ProbeSpec } from "#core/http";
import type { EngineOptions } from "#core/options";
import type { EngineState } from "#core/state";
import { hostKey } from "#net/hostKey";
import { configStore } from "#stores/configStore";

// Every probe the plugin sends goes through ProbeLimiter, which shares limits per
// registrable domain across all concurrent scans: at most `concurrency` probes in flight
// and at most `rps` dispatches per second (0 = uncapped). Queued probes run scan-first
// (lower scan id first) so each scan finishes, and produces its finding, as early as
// possible. A 429, or a 503 with Retry-After, pauses the domain; repeated block signals
// trip a circuit breaker. A scan that hits a block, a deadline or an open breaker is
// aborted: every further send for it rejects with ScanAbortedError.

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
const QUEUE_WAIT_MINUTES = 5;
const SCAN_DEADLINE_SECONDS = 90;
const RETRY_AFTER_CAP_MINUTES = 5;
const FIRST_BACKOFF_SECONDS = 10;
const SECOND_BACKOFF_SECONDS = 30;
const LAST_BACKOFF_SECONDS = 90;
const BREAKER_THRESHOLD = 3;
const BREAKER_MINUTES = 15;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVICE_UNAVAILABLE = 503;

export const LIMITS = {
  queueWaitMs: QUEUE_WAIT_MINUTES * MS_PER_MINUTE,
  scanDeadlineMs: SCAN_DEADLINE_SECONDS * MS_PER_SECOND,
  retryAfterCapMs: RETRY_AFTER_CAP_MINUTES * MS_PER_MINUTE,
  backoffMs: [
    FIRST_BACKOFF_SECONDS * MS_PER_SECOND,
    SECOND_BACKOFF_SECONDS * MS_PER_SECOND,
    LAST_BACKOFF_SECONDS * MS_PER_SECOND,
  ],
  breakerWindowMs: 2 * MS_PER_MINUTE,
  breakerThreshold: BREAKER_THRESHOLD,
  breakerMs: BREAKER_MINUTES * MS_PER_MINUTE,
  // A domain whose oldest queued probe has waited this long is backlogged: scans there skip
  // probes that only add detail.
  backlogMs: MS_PER_MINUTE,
};

// Per-probe timeouts passed to sdk.requests.send. A timed-out probe rejects like any
// other failed send; it is not treated as a block signal.
export const SEND_TIMEOUTS = { connect: 10_000, response: 15_000, global: 20_000 };

export class ScanAbortedError extends Error {
  constructor(readonly reason: string) {
    super(`Scan aborted: ${reason}`);
    this.name = "ScanAbortedError";
  }
}

export function isScanAborted(error: unknown): error is ScanAbortedError {
  return error instanceof ScanAbortedError;
}

type Log = (msg: string) => void;
type RawSend = (spec: ProbeSpec, options: SendOptions) => Promise<Exchange>;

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

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LimitSettings {
  concurrency: number;
  rps: number;
}

export interface ThrottledHost {
  host: string;
  state: "cooldown" | "circuit-open";
  remainingMs: number;
  queued: number;
  inFlight: number;
  recentBlocks: number;
}

interface Pending {
  scan: Scan;
  seq: number;
  queuedAt: number;
  spec: ProbeSpec;
  rawSend: RawSend;
  timer?: unknown;
  resolve: (value: Exchange) => void;
  reject: (reason: unknown) => void;
}

interface HostState {
  key: string;
  inFlight: number;
  queue: Pending[];
  nextDispatchAt: number;
  cooldownUntil: number;
  breakerUntil: number;
  blockTimes: number[];
  consecutiveBlocks: number;
  wakeTimer?: unknown;
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function configLimits(): LimitSettings {
  return {
    concurrency: configStore.get("probeConcurrency"),
    rps: configStore.get("probeRatePerSecond"),
  };
}

/**
 * Parses a Retry-After header value (delta-seconds or an HTTP date).
 *
 * Returns:
 *   Milliseconds to wait, clamped to [0, LIMITS.retryAfterCapMs], or undefined when the
 *   header is absent or unparseable.
 */
export function parseRetryAfter(value: unknown, now: number): number | undefined {
  const raw: unknown = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return undefined;
  }
  const trimmed = raw.trim();
  const delayMs = /^\d+$/.test(trimmed)
    ? Number(trimmed) * MS_PER_SECOND
    : Date.parse(trimmed) - now;
  if (Number.isNaN(delayMs)) {
    return undefined;
  }
  return Math.min(Math.max(delayMs, 0), LIMITS.retryAfterCapMs);
}

interface BlockSignal {
  code: number;
  retryAfterMs: number | undefined;
}

function blockSignal(response: HttpResponse, now: number): BlockSignal | undefined {
  const code = response.getCode();
  const retryAfterMs = parseRetryAfter(response.getHeader("Retry-After"), now);
  if (code === HTTP_TOO_MANY_REQUESTS) {
    return { code, retryAfterMs };
  }
  if (code === HTTP_SERVICE_UNAVAILABLE && retryAfterMs !== undefined) {
    return { code, retryAfterMs };
  }
  return undefined;
}

export class ProbeLimiter {
  private hosts = new Map<string, HostState>();
  private nextScanId = 1;
  private nextSeq = 1;

  constructor(
    private readonly clock: Clock = realClock,
    private readonly limits: () => LimitSettings = configLimits,
  ) {}

  beginScan(log: Log): Scan {
    return { id: this.nextScanId++, startedAt: this.clock.now(), log, onAbort: [] };
  }

  /**
   * Queues one probe for `spec`'s domain and sends it when the domain's limits allow.
   *
   * Raises:
   *   ScanAbortedError: the scan was aborted, its deadline passed, the domain's circuit
   *     breaker is open, or this probe was answered with a block signal.
   */
  send(rawSend: RawSend, spec: ProbeSpec, scan: Scan): Promise<Exchange> {
    if (scan.abortReason) {
      return Promise.reject(new ScanAbortedError(scan.abortReason));
    }
    const state = this.stateFor(hostKey(spec.getHost()));
    if (state.breakerUntil > this.clock.now()) {
      return Promise.reject(this.abort(state, scan, `circuit breaker open for ${state.key}`));
    }
    return new Promise((resolve, reject) => {
      const entry: Pending = {
        scan,
        seq: this.nextSeq++,
        queuedAt: this.clock.now(),
        spec,
        rawSend,
        resolve,
        reject,
      };
      this.enqueue(state, entry);
      this.pump(state);
    });
  }

  /** Domains currently cooling down or with an open circuit breaker. */
  throttledHosts(): ThrottledHost[] {
    const now = this.clock.now();
    const out: ThrottledHost[] = [];
    for (const state of this.hosts.values()) {
      const isOpen = state.breakerUntil > now;
      if (!isOpen && state.cooldownUntil <= now) {
        continue;
      }
      out.push({
        host: state.key,
        state: isOpen ? "circuit-open" : "cooldown",
        remainingMs: (isOpen ? state.breakerUntil : state.cooldownUntil) - now,
        queued: state.queue.length,
        inFlight: state.inFlight,
        recentBlocks: state.blockTimes.filter((time) => now - time < LIMITS.breakerWindowMs).length,
      });
    }
    return out;
  }

  /** Whether a probe queued for `host`'s domain has waited longer than LIMITS.backlogMs. */
  isBacklogged(host: string): boolean {
    const state = this.hosts.get(hostKey(host));
    if (!state) {
      return false;
    }
    const now = this.clock.now();
    return state.queue.some((queued) => now - queued.queuedAt > LIMITS.backlogMs);
  }

  /** Whether `host`'s domain has no probe queued or in flight and is not throttled. */
  isIdle(host: string): boolean {
    const state = this.hosts.get(hostKey(host));
    if (!state) {
      return true;
    }
    const now = this.clock.now();
    return (
      state.queue.length === 0 &&
      state.inFlight === 0 &&
      state.cooldownUntil <= now &&
      state.breakerUntil <= now
    );
  }

  /** Clears a domain's cooldown, circuit breaker and block history. */
  resetHost(host: string): boolean {
    const state = this.hosts.get(hostKey(host));
    if (!state) {
      return false;
    }
    state.cooldownUntil = 0;
    state.breakerUntil = 0;
    state.blockTimes = [];
    state.consecutiveBlocks = 0;
    this.pump(state);
    return true;
  }

  private stateFor(key: string): HostState {
    let state = this.hosts.get(key);
    if (!state) {
      state = {
        key,
        inFlight: 0,
        queue: [],
        nextDispatchAt: 0,
        cooldownUntil: 0,
        breakerUntil: 0,
        blockTimes: [],
        consecutiveBlocks: 0,
      };
      this.hosts.set(key, state);
    }
    return state;
  }

  private deadlineFor(scan: Scan): number {
    return scan.firstDispatchAt === undefined
      ? scan.startedAt + LIMITS.queueWaitMs
      : scan.firstDispatchAt + LIMITS.scanDeadlineMs;
  }

  private enqueue(state: HostState, entry: Pending): void {
    const index = state.queue.findIndex((queued) => queued.scan.id > entry.scan.id);
    if (index === -1) {
      state.queue.push(entry);
    } else {
      state.queue.splice(index, 0, entry);
    }
    this.armDeadline(state, entry);
  }

  private armDeadline(state: HostState, entry: Pending): void {
    const wait = Math.max(this.deadlineFor(entry.scan) - this.clock.now(), 0);
    entry.timer = this.clock.setTimeout(() => {
      if (this.deadlineFor(entry.scan) > this.clock.now()) {
        this.armDeadline(state, entry);
        return;
      }
      this.abort(state, entry.scan, `deadline passed waiting for ${state.key}`);
    }, wait);
  }

  // Marks the scan aborted, rejects its queued probes on this domain, and returns the
  // error for the caller to reject with.
  private abort(state: HostState, scan: Scan, reason: string): ScanAbortedError {
    if (!scan.abortReason) {
      scan.abortReason = reason;
      scan.log(`[Reflector++] Scan ${String(scan.id)} aborted: ${reason}`);
    }
    const err = new ScanAbortedError(scan.abortReason);
    const kept: Pending[] = [];
    for (const queued of state.queue) {
      if (queued.scan === scan) {
        this.settle(queued, () => {
          queued.reject(err);
        });
      } else {
        kept.push(queued);
      }
    }
    state.queue = kept;
    return err;
  }

  private settle(entry: Pending, finish: () => void): void {
    if (entry.timer !== undefined) {
      this.clock.clearTimeout(entry.timer);
    }
    entry.timer = undefined;
    finish();
  }

  private pump(state: HostState): void {
    if (state.wakeTimer !== undefined) {
      this.clock.clearTimeout(state.wakeTimer);
    }
    state.wakeTimer = undefined;
    const { concurrency, rps } = this.limits();
    while (state.queue.length > 0 && state.inFlight < Math.max(concurrency, 1)) {
      const now = this.clock.now();
      const readyAt = Math.max(state.cooldownUntil, rps > 0 ? state.nextDispatchAt : 0);
      if (readyAt > now) {
        state.wakeTimer = this.clock.setTimeout(() => {
          this.pump(state);
        }, readyAt - now);
        return;
      }
      const entry = state.queue.shift() as Pending;
      if (this.deadlineFor(entry.scan) <= now) {
        state.queue.unshift(entry);
        this.abort(state, entry.scan, `deadline passed waiting for ${state.key}`);
        continue;
      }
      this.dispatch(state, entry, now, rps);
    }
    this.pruneIfIdle(state);
  }

  private dispatch(state: HostState, entry: Pending, now: number, rps: number): void {
    if (entry.timer !== undefined) {
      this.clock.clearTimeout(entry.timer);
    }
    entry.timer = undefined;
    state.inFlight++;
    if (entry.scan.firstDispatchAt === undefined) {
      entry.scan.firstDispatchAt = now;
    }
    if (rps > 0) {
      state.nextDispatchAt = now + MS_PER_SECOND / rps;
    }
    entry.rawSend(entry.spec, { timeouts: SEND_TIMEOUTS }).then(
      (result) => {
        this.onResult(state, entry, result);
      },
      (error: unknown) => {
        state.inFlight--;
        entry.reject(error);
        this.pump(state);
      },
    );
  }

  private onResult(state: HostState, entry: Pending, result: Exchange): void {
    state.inFlight--;
    const block = blockSignal(result.response, this.clock.now());
    if (block) {
      this.recordBlock(state, block, entry.scan.log);
      entry.reject(
        this.abort(state, entry.scan, `${state.key} answered HTTP ${String(block.code)}`),
      );
    } else {
      state.consecutiveBlocks = 0;
      entry.resolve(result);
    }
    this.pump(state);
  }

  private recordBlock(state: HostState, block: BlockSignal, log: Log): void {
    const now = this.clock.now();
    state.blockTimes = state.blockTimes.filter((time) => now - time < LIMITS.breakerWindowMs);
    state.blockTimes.push(now);
    state.consecutiveBlocks++;
    if (state.blockTimes.length >= LIMITS.breakerThreshold) {
      state.breakerUntil = now + LIMITS.breakerMs;
      log(
        `[Reflector++] Circuit breaker open for ${state.key}: ${String(state.blockTimes.length)} block ` +
          `signals in ${String(LIMITS.breakerWindowMs / MS_PER_SECOND)}s; pausing probes for ` +
          `${String(LIMITS.breakerMs / MS_PER_MINUTE)} min`,
      );
      for (const queued of [...state.queue]) {
        this.abort(state, queued.scan, `circuit breaker open for ${state.key}`);
      }
      return;
    }
    const backoff =
      LIMITS.backoffMs[Math.min(state.consecutiveBlocks, LIMITS.backoffMs.length) - 1];
    const wait = block.retryAfterMs ?? backoff ?? LAST_BACKOFF_SECONDS * MS_PER_SECOND;
    state.cooldownUntil = Math.max(state.cooldownUntil, now + wait);
    log(
      `[Reflector++] ${state.key} answered HTTP ${String(block.code)}; cooling down for ` +
        `${String(Math.round(wait / MS_PER_SECOND))}s`,
    );
  }

  // Drops the state of a domain with nothing pending, throttled or remembered, so the
  // map does not grow with every host ever probed.
  private pruneIfIdle(state: HostState): void {
    const now = this.clock.now();
    const isIdle =
      state.queue.length === 0 &&
      state.inFlight === 0 &&
      state.cooldownUntil <= now &&
      state.breakerUntil <= now &&
      state.nextDispatchAt <= now &&
      state.blockTimes.every((time) => now - time >= LIMITS.breakerWindowMs);
    if (isIdle) {
      this.hosts.delete(state.key);
    }
  }
}

export const probeLimiter = new ProbeLimiter();

/** The SDK surface a scan's analysis code uses: logging, and probes via the limiter. */
export interface ScanSdk {
  hooks: EngineHooks;
  options: EngineOptions;
  state: EngineState;
  requests: { send: (spec: ProbeSpec) => Promise<Exchange> };
  scan: Scan;
}

/**
 * Builds the SDK handed to a scan's analysis code. Its `requests.send` routes through
 * `limiter`, so no analysis code can send a probe that bypasses the per-domain limits.
 */
export function scanSdk(
  sdk: PluginSdk,
  scan: Scan,
  options: EngineOptions,
  state: EngineState,
  limiter: ProbeLimiter = probeLimiter,
): ScanSdk {
  function rawSend(spec: ProbeSpec, sendOptions: SendOptions): Promise<Exchange> {
    return sendSpec(sdk, spec, sendOptions);
  }
  return {
    hooks: standardHooks((message) => {
      sdk.console.log(message);
    }),
    options,
    state,
    requests: { send: (spec) => limiter.send(rawSend, spec, scan) },
    scan,
  };
}
