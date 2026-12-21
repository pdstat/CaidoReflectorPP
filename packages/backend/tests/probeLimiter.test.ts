import { abortReason } from "#core/scan";
import { scanSdk } from "#core/caido";
import { ScanAbortedError } from "#core/scan";
import {
  LIMITS,
  ProbeLimiter,
  SEND_TIMEOUTS,
  parseRetryAfter,
  type Clock,
  type LimitSettings,
} from "#net/probeLimiter";
import type { PluginSdk } from "#core/caido";
import { CAIDO_CAPABILITIES, type Transport, type TransportSendOptions } from "#core/transport";
import type { Exchange, ProbeSpec } from "#core/http";
import { fakeExchange, fakeResponse, fakeSpec } from "#fakes/caido";
import { DEFAULT_ENGINE_OPTIONS } from "#core/options";
import { createEngineState } from "#core/state";

// Manual clock: timers fire only when the test advances time.
class FakeClock implements Clock {
  private time = 1_000_000;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private nextId = 1;

  now(): number {
    return this.time;
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const timerId = this.nextId++;
    this.timers.set(timerId, { at: this.time + delayMs, fn: callback });
    return timerId;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  async advance(delayMs: number): Promise<void> {
    const end = this.time + delayMs;
    for (;;) {
      await flush();
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= end)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (!due) {
        break;
      }
      this.timers.delete(due[0]);
      this.time = due[1].at;
      due[1].fn();
    }
    this.time = end;
    await flush();
  }
}

async function flush() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

function spec(host: string, label = ""): ProbeSpec {
  return fakeSpec({ url: `https://${host}/${label}` });
}

function response(code: number, headers: Record<string, string> = {}): Exchange {
  return fakeExchange(fakeResponse({ code, headers }));
}

interface SendCall {
  spec: ProbeSpec;
  options: TransportSendOptions;
  settle: (result: Exchange) => void;
  fail: (error: unknown) => void;
}

function nth(calls: SendCall[], index: number): SendCall {
  const call = calls[index];
  if (call === undefined) {
    throw new Error(`no send call ${String(index)}`);
  }
  return call;
}

// A transport whose requests stay in flight until the test settles them.
function controllableSend() {
  const calls: SendCall[] = [];
  const send: Transport = {
    capabilities: CAIDO_CAPABILITIES,
    send: (probe, options) =>
      new Promise<Exchange>((resolve, reject) => {
        calls.push({ spec: probe, options, settle: resolve, fail: reject });
      }),
  };
  return { send, calls };
}

function setup(limits: LimitSettings = { concurrency: 2, rps: 0 }) {
  const clock = new FakeClock();
  const settings = { ...limits };
  const limiter = new ProbeLimiter(() => settings, clock);
  const log = vi.fn();
  return { clock, limiter, settings, log };
}

describe("ProbeLimiter concurrency and ordering", () => {
  test("never exceeds the per-domain concurrency cap", async () => {
    const { limiter, log } = setup({ concurrency: 2, rps: 0 });
    const { send, calls } = controllableSend();
    const scan = limiter.beginScan(log);
    const results = [1, 2, 3, 4, 5].map((index) =>
      limiter.send(send, spec("a.example.com", `p${String(index)}`), scan),
    );
    await flush();
    expect(calls).toHaveLength(2);
    nth(calls, 0).settle(response(200));
    await flush();
    expect(calls).toHaveLength(3);
    for (const call of calls.slice(1)) {
      call.settle(response(200));
    }
    await flush();
    for (const call of calls.slice(3)) {
      call.settle(response(200));
    }
    await Promise.all(results);
    expect(calls).toHaveLength(5);
  });

  test("subdomains of one registrable domain share the cap; other domains do not", async () => {
    const { limiter, log } = setup({ concurrency: 1, rps: 0 });
    const { send, calls } = controllableSend();
    const scan = limiter.beginScan(log);
    void limiter.send(send, spec("api.example.co.uk"), scan);
    void limiter.send(send, spec("www.example.co.uk"), scan);
    void limiter.send(send, spec("other.org"), scan);
    await flush();
    expect(calls.map((call) => call.spec.getHost())).toEqual(["api.example.co.uk", "other.org"]);
  });

  test("queued probes run scan-first, not in arrival order", async () => {
    const { limiter, log } = setup({ concurrency: 1, rps: 0 });
    const { send, calls } = controllableSend();
    const first = limiter.beginScan(log);
    const second = limiter.beginScan(log);
    void limiter.send(send, spec("x.com", "first-1"), first);
    void limiter.send(send, spec("x.com", "second-1"), second);
    void limiter.send(send, spec("x.com", "first-2"), first);
    await flush();
    for (let i = 0; i < 3; i++) {
      nth(calls, i).settle(response(200));
      await flush();
    }
    expect(calls.map((call) => call.spec.getPath())).toEqual(["/first-1", "/first-2", "/second-1"]);
  });

  test("spaces dispatches by the requests-per-second cap", async () => {
    const { clock, limiter, log } = setup({ concurrency: 10, rps: 5 });
    const { send, calls } = controllableSend();
    const scan = limiter.beginScan(log);
    for (let i = 0; i < 3; i++) {
      void limiter.send(send, spec("x.com"), scan);
    }
    await flush();
    expect(calls).toHaveLength(1);
    await clock.advance(199);
    expect(calls).toHaveLength(1);
    await clock.advance(1);
    expect(calls).toHaveLength(2);
    await clock.advance(200);
    expect(calls).toHaveLength(3);
  });

  test("rate 0 means uncapped: only concurrency applies", async () => {
    const { limiter, log } = setup({ concurrency: 4, rps: 0 });
    const { send, calls } = controllableSend();
    const scan = limiter.beginScan(log);
    for (let i = 0; i < 4; i++) {
      void limiter.send(send, spec("x.com"), scan);
    }
    await flush();
    expect(calls).toHaveLength(4);
  });

  test("passes the scan's signal and the per-probe timeouts to the transport", async () => {
    const { limiter, log } = setup();
    const { send, calls } = controllableSend();
    const scan = limiter.beginScan(log);
    void limiter.send(send, spec("x.com"), scan);
    await flush();
    expect(nth(calls, 0).options).toEqual({ signal: scan.signal, timeouts: SEND_TIMEOUTS });
  });

  test("a failed send rejects that probe only and frees its slot", async () => {
    const { limiter, log } = setup({ concurrency: 1, rps: 0 });
    const { send, calls } = controllableSend();
    const scan = limiter.beginScan(log);
    const first = limiter.send(send, spec("x.com"), scan);
    const second = limiter.send(send, spec("x.com"), scan);
    await flush();
    nth(calls, 0).fail(new Error("Timeout"));
    await expect(first).rejects.toThrow("Timeout");
    await flush();
    nth(calls, 1).settle(response(200));
    await expect(second).resolves.toBeDefined();
    expect(abortReason(scan)).toBeUndefined();
  });
});

describe("ProbeLimiter block handling", () => {
  test("429 with Retry-After aborts the scan and pauses the domain for that long", async () => {
    const { clock, limiter, log } = setup({ concurrency: 1, rps: 0 });
    const { send, calls } = controllableSend();
    const blocked = limiter.beginScan(log);
    const other = limiter.beginScan(log);
    const hit = limiter.send(send, spec("x.com"), blocked);
    const waiting = limiter.send(send, spec("x.com"), other);
    await flush();
    nth(calls, 0).settle(response(429, { "Retry-After": "5" }));
    await expect(hit).rejects.toBeInstanceOf(ScanAbortedError);
    expect(abortReason(blocked)).toMatch(/HTTP 429/);
    await clock.advance(4_999);
    expect(calls).toHaveLength(1);
    await clock.advance(1);
    expect(calls).toHaveLength(2);
    nth(calls, 1).settle(response(200));
    await expect(waiting).resolves.toBeDefined();
  });

  test("without Retry-After, consecutive blocks back off 10s then 30s", async () => {
    const { clock, limiter, log } = setup({ concurrency: 1, rps: 0 });
    const { send, calls } = controllableSend();
    void limiter.send(send, spec("x.com"), limiter.beginScan(log)).catch(() => {});
    void limiter.send(send, spec("x.com"), limiter.beginScan(log)).catch(() => {});
    void limiter.send(send, spec("x.com"), limiter.beginScan(log)).catch(() => {});
    await flush();
    nth(calls, 0).settle(response(429));
    await clock.advance(9_999);
    expect(calls).toHaveLength(1);
    await clock.advance(1);
    expect(calls).toHaveLength(2);
    nth(calls, 1).settle(response(429));
    await clock.advance(29_999);
    expect(calls).toHaveLength(2);
    await clock.advance(1);
    expect(calls).toHaveLength(3);
  });

  test("503 counts as a block only when it carries Retry-After", async () => {
    const { limiter, log } = setup();
    const { send, calls } = controllableSend();
    const plain = limiter.beginScan(log);
    const pending = limiter.send(send, spec("x.com"), plain);
    await flush();
    nth(calls, 0).settle(response(503));
    await expect(pending).resolves.toBeDefined();
    expect(abortReason(plain)).toBeUndefined();

    const retry = limiter.beginScan(log);
    const retryPending = limiter.send(send, spec("x.com"), retry);
    await flush();
    nth(calls, 1).settle(response(503, { "Retry-After": "2" }));
    await expect(retryPending).rejects.toBeInstanceOf(ScanAbortedError);
  });

  test("403 is not a block signal", async () => {
    const { limiter, log } = setup();
    const { send, calls } = controllableSend();
    const scan = limiter.beginScan(log);
    const pending = limiter.send(send, spec("x.com"), scan);
    await flush();
    nth(calls, 0).settle(response(403));
    await expect(pending).resolves.toBeDefined();
    expect(limiter.throttledHosts()).toEqual([]);
  });

  test("3 blocks within 2 minutes open the circuit breaker for 15 minutes", async () => {
    const { clock, limiter, log } = setup({ concurrency: 3, rps: 0 });
    const { send, calls } = controllableSend();
    for (let i = 0; i < 3; i++) {
      void limiter.send(send, spec("x.com"), limiter.beginScan(log)).catch(() => {});
    }
    const queuedScan = limiter.beginScan(log);
    const queued = limiter.send(send, spec("x.com"), queuedScan);
    await flush();
    for (const call of calls) {
      call.settle(response(429, { "Retry-After": "1" }));
    }
    await expect(queued).rejects.toBeInstanceOf(ScanAbortedError);
    expect(abortReason(queuedScan)).toMatch(/circuit breaker open/);
    expect(limiter.throttledHosts()).toEqual([
      expect.objectContaining({
        host: "x.com",
        state: "circuit-open",
        remainingMs: LIMITS.breakerMs,
      }),
    ]);

    const fresh = limiter.beginScan(log);
    await expect(limiter.send(send, spec("x.com"), fresh)).rejects.toBeInstanceOf(ScanAbortedError);
    expect(calls).toHaveLength(3);

    await clock.advance(LIMITS.breakerMs);
    const after = limiter.send(send, spec("x.com"), limiter.beginScan(log));
    await flush();
    expect(calls).toHaveLength(4);
    nth(calls, 3).settle(response(200));
    await expect(after).resolves.toBeDefined();
  });

  test("resetHost clears a cooldown and resumes the queue", async () => {
    const { limiter, log } = setup({ concurrency: 1, rps: 0 });
    const { send, calls } = controllableSend();
    void limiter.send(send, spec("api.x.com"), limiter.beginScan(log)).catch(() => {});
    const waiting = limiter.send(send, spec("api.x.com"), limiter.beginScan(log));
    await flush();
    nth(calls, 0).settle(response(429, { "Retry-After": "300" }));
    await flush();
    expect(limiter.throttledHosts()[0]).toMatchObject({
      host: "x.com",
      state: "cooldown",
      queued: 1,
    });
    expect(limiter.resetHost("x.com")).toBe(true);
    await flush();
    expect(calls).toHaveLength(2);
    nth(calls, 1).settle(response(200));
    await expect(waiting).resolves.toBeDefined();
    expect(limiter.resetHost("never-seen.com")).toBe(false);
  });
});

describe("ProbeLimiter deadlines", () => {
  test("a scan still queued after the queue-wait limit is aborted", async () => {
    const { clock, limiter, log } = setup({ concurrency: 1, rps: 0 });
    const { send } = controllableSend();
    void limiter.send(send, spec("x.com"), limiter.beginScan(log));
    const starved = limiter.beginScan(log);
    const pending = limiter.send(send, spec("x.com"), starved);
    const settled = pending.catch((error: unknown) => error);
    await clock.advance(LIMITS.queueWaitMs);
    expect(await settled).toBeInstanceOf(ScanAbortedError);
    expect(abortReason(starved)).toMatch(/deadline/);
  });

  test("probes sent after the scan deadline reject without reaching the network", async () => {
    const { clock, limiter, log } = setup();
    const { send, calls } = controllableSend();
    const scan = limiter.beginScan(log);
    void limiter.send(send, spec("x.com"), scan);
    await flush();
    nth(calls, 0).settle(response(200));
    await clock.advance(LIMITS.scanDeadlineMs);
    await expect(limiter.send(send, spec("x.com"), scan)).rejects.toBeInstanceOf(ScanAbortedError);
    expect(calls).toHaveLength(1);
  });

  test("an aborted scan's later sends reject immediately", async () => {
    const { limiter, log } = setup();
    const { send, calls } = controllableSend();
    const scan = limiter.beginScan(log);
    scan.abort("test");
    await expect(limiter.send(send, spec("x.com"), scan)).rejects.toThrow("Scan aborted: test");
    await flush();
    expect(calls).toHaveLength(0);
  });
});

describe("ProbeLimiter backlog and idleness", () => {
  test("a domain is backlogged once a queued probe has waited longer than backlogMs", async () => {
    const { clock, limiter, log } = setup({ concurrency: 1, rps: 0 });
    const { send } = controllableSend();
    void limiter.send(send, spec("api.x.com"), limiter.beginScan(log)).catch(() => {});
    void limiter.send(send, spec("www.x.com"), limiter.beginScan(log)).catch(() => {});
    await flush();
    expect(limiter.isBacklogged("x.com")).toBe(false);
    await clock.advance(LIMITS.backlogMs);
    expect(limiter.isBacklogged("x.com")).toBe(false);
    await clock.advance(1);
    expect(limiter.isBacklogged("api.x.com")).toBe(true);
    expect(limiter.isBacklogged("other.com")).toBe(false);
  });

  test("a probe long in flight, with none queued, is not a backlog", async () => {
    const { clock, limiter, log } = setup({ concurrency: 1, rps: 0 });
    const { send } = controllableSend();
    void limiter.send(send, spec("x.com"), limiter.beginScan(log)).catch(() => {});
    await clock.advance(LIMITS.backlogMs + 1);
    expect(limiter.isBacklogged("x.com")).toBe(false);
  });

  test("a domain is idle with nothing queued or in flight and no cooldown", async () => {
    const { clock, limiter, log } = setup({ concurrency: 1, rps: 0 });
    const { send, calls } = controllableSend();
    expect(limiter.isIdle("x.com")).toBe(true);
    const first = limiter.send(send, spec("x.com"), limiter.beginScan(log));
    const second = limiter.send(send, spec("x.com"), limiter.beginScan(log));
    await flush();
    expect(limiter.isIdle("x.com")).toBe(false);
    nth(calls, 0).settle(response(200));
    await first;
    expect(limiter.isIdle("x.com")).toBe(false);
    nth(calls, 1).settle(response(429, { "Retry-After": "5" }));
    await expect(second).rejects.toBeInstanceOf(ScanAbortedError);
    expect(limiter.isIdle("x.com")).toBe(false);
    await clock.advance(5_000);
    expect(limiter.isIdle("x.com")).toBe(true);
    expect(limiter.isIdle("other.com")).toBe(true);
  });

  test("a domain with its circuit breaker open is not idle", async () => {
    const { clock, limiter, log } = setup({ concurrency: 1, rps: 0 });
    const { send, calls } = controllableSend();
    for (let i = 0; i < LIMITS.breakerThreshold; i++) {
      const pending = limiter.send(send, spec("x.com"), limiter.beginScan(log)).catch(() => {});
      await clock.advance(0);
      nth(calls, i).settle(response(429, { "Retry-After": "0" }));
      await pending;
    }
    expect(limiter.throttledHosts()[0]?.state).toBe("circuit-open");
    await clock.advance(LIMITS.breakerMs - 1);
    expect(limiter.isIdle("x.com")).toBe(false);
    await clock.advance(1);
    expect(limiter.isIdle("x.com")).toBe(true);
  });
});

describe("parseRetryAfter", () => {
  const now = Date.parse("2026-11-24T12:00:00Z");
  test.each([
    [["7"], 7_000],
    ["0", 0],
    ["99999", LIMITS.retryAfterCapMs],
    ["Tue, 24 Nov 2026 12:00:30 GMT", 30_000],
    ["Tue, 24 Nov 2026 11:00:00 GMT", 0],
  ])("%j -> %j ms", (value, expected) => {
    expect(parseRetryAfter(value, now)).toBe(expected);
  });

  test.each([[undefined], [""], ["soon"], [[]]])("%o is not a Retry-After", (value) => {
    expect(parseRetryAfter(value, now)).toBeUndefined();
  });
});

describe("scanSdk", () => {
  test("routes requests.send through the limiter to Caido with timeouts; logs to the console", async () => {
    const send = vi.fn(() => Promise.resolve(response(200)));
    const consoleLog = vi.fn();
    const raw: PluginSdk = {
      console: { log: consoleLog, error: vi.fn() },
      requests: { send },
      findings: { create: vi.fn() },
    };
    const state = createEngineState(() => ({ concurrency: 2, rps: 0 }), new FakeClock());
    const scan = state.limiter.beginScan(vi.fn());
    const sdk = scanSdk(raw, scan, DEFAULT_ENGINE_OPTIONS, state);
    await sdk.requests.send(spec("x.com"));
    expect(send).toHaveBeenCalledWith(expect.anything(), { timeouts: SEND_TIMEOUTS });
    expect(sdk.capabilities).toBe(CAIDO_CAPABILITIES);
    sdk.hooks.log("probe sent");
    expect(consoleLog).toHaveBeenCalledWith("probe sent");
    expect(sdk.scan).toBe(scan);
  });
});
