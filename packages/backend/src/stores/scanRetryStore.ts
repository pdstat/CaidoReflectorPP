// Scans the probe limiter dropped (a queue wait or scan deadline passed, or the domain
// blocked them), kept to run once more when their domain is idle. A scan dropped again, or
// past a cap, is missed: its request is listed so the user can revisit it. Each domain may
// hold only part of the queue, so a domain that blocks every scan cannot crowd out the rest.
// What a scan had confirmed before it was dropped waits with it.

import { type AnalyzedReflectedParameter, type Exchange, hostKey } from "@pdstat/reflector-core";

const MAX_PENDING = 100;
const MAX_PENDING_PER_DOMAIN = 10;
const MAX_MISSED_LISTED = 50;

type DroppedRequest = Pick<Exchange["request"], "getMethod" | "getUrl" | "getHost">;

interface ScanInput {
  request: DroppedRequest;
}

export interface DroppedScan<Input extends ScanInput> {
  input: Input;
  host: string;
  label: string;
  // The reflections the scan had confirmed.
  found: AnalyzedReflectedParameter[];
}

export interface ScanDropStats {
  pending: number;
  retried: number;
  missed: number;
  // The most recent missed requests, newest first ("GET https://…").
  missedRequests: string[];
}

function requestLabel(request: DroppedRequest): string {
  return `${request.getMethod()} ${request.getUrl()}`;
}

/** Holds dropped scans of `Input`, the exchange a scan runs on. */
export class ScanRetryStore<Input extends ScanInput = ScanInput> {
  private pending: Array<DroppedScan<Input>> = [];
  private retried = 0;
  private missed = 0;
  private missedRequests: string[] = [];

  /**
   * Records a dropped scan of `input`; `attempt` is 0 for a first scan, 1 for a retry. `found`
   * is what it had confirmed, given back with the scan when it is retried.
   */
  dropped(
    input: Input,
    attempt: number,
    found: AnalyzedReflectedParameter[] = [],
  ): "pending" | "missed" {
    const label = requestLabel(input.request);
    const host = input.request.getHost();
    // The same request already waiting covers this one.
    if (attempt === 0 && this.pending.some((dropped) => dropped.label === label)) {
      return "pending";
    }
    if (attempt > 0 || this.pending.length >= MAX_PENDING || this.domainFull(host)) {
      this.missed++;
      this.missedRequests = [label, ...this.missedRequests].slice(0, MAX_MISSED_LISTED);
      return "missed";
    }
    this.pending.push({ input, host, label, found });
    return "pending";
  }

  private domainFull(host: string): boolean {
    const key = hostKey(host);
    let count = 0;
    for (const dropped of this.pending) {
      if (hostKey(dropped.host) === key) {
        count++;
      }
    }
    return count >= MAX_PENDING_PER_DOMAIN;
  }

  /** Takes the oldest pending scan of each domain `isIdle` accepts. */
  takeReady(isIdle: (host: string) => boolean): Array<DroppedScan<Input>> {
    const ready: Array<DroppedScan<Input>> = [];
    const hosts = new Set<string>();
    this.pending = this.pending.filter((dropped) => {
      if (hosts.has(dropped.host) || !isIdle(dropped.host)) {
        return true;
      }
      hosts.add(dropped.host);
      ready.push(dropped);
      return false;
    });
    this.retried += ready.length;
    return ready;
  }

  stats(): ScanDropStats {
    return {
      pending: this.pending.length,
      retried: this.retried,
      missed: this.missed,
      missedRequests: [...this.missedRequests],
    };
  }
}

export const scanRetries = new ScanRetryStore<Exchange>();
