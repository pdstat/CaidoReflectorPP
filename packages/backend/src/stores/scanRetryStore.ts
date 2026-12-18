// Scans the probe limiter dropped (a queue wait or scan deadline passed, or the domain
// blocked them), kept to run once more when their domain is idle. A scan dropped again, or
// past a cap, is missed: its request is listed so the user can revisit it. Each domain may
// hold only part of the queue, so a domain that blocks every scan cannot crowd out the rest.

import { hostKey } from "#net/hostKey";

const MAX_PENDING = 100;
const MAX_PENDING_PER_DOMAIN = 10;
const MAX_MISSED_LISTED = 50;

export interface DroppedScan {
  input: any;
  host: string;
  label: string;
}

export interface ScanDropStats {
  pending: number;
  retried: number;
  missed: number;
  // The most recent missed requests, newest first ("GET https://…").
  missedRequests: string[];
}

interface DroppedRequest {
  getMethod?: () => string;
  getUrl?: () => string;
  getPath?: () => string;
  getHost?: () => string;
}

function requestLabel(request: DroppedRequest): string {
  return `${request.getMethod?.() ?? "GET"} ${request.getUrl?.() ?? request.getPath?.() ?? ""}`;
}

export class ScanRetryStore {
  private pending: DroppedScan[] = [];
  private retried = 0;
  private missed = 0;
  private missedRequests: string[] = [];

  /** Records a dropped scan of `input`; `attempt` is 0 for a first scan, 1 for a retry. */
  dropped(input: any, attempt: number): "pending" | "missed" {
    const request: DroppedRequest = input.request;
    const label = requestLabel(request);
    const host = request.getHost?.() ?? "";
    // The same request already waiting covers this one.
    if (attempt === 0 && this.pending.some((d) => d.label === label)) {
      return "pending";
    }
    if (attempt > 0 || this.pending.length >= MAX_PENDING || this.domainFull(host)) {
      this.missed++;
      this.missedRequests = [label, ...this.missedRequests].slice(0, MAX_MISSED_LISTED);
      return "missed";
    }
    this.pending.push({ input, host, label });
    return "pending";
  }

  private domainFull(host: string): boolean {
    const key = hostKey(host);
    let count = 0;
    for (const d of this.pending) {
      if (hostKey(d.host) === key) {
        count++;
      }
    }
    return count >= MAX_PENDING_PER_DOMAIN;
  }

  /** Takes the oldest pending scan of each domain `isIdle` accepts. */
  takeReady(isIdle: (host: string) => boolean): DroppedScan[] {
    const ready: DroppedScan[] = [];
    const hosts = new Set<string>();
    this.pending = this.pending.filter((d) => {
      if (hosts.has(d.host) || !isIdle(d.host)) {
        return true;
      }
      hosts.add(d.host);
      ready.push(d);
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

export const scanRetries = new ScanRetryStore();
