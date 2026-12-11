// Scans the probe limiter dropped (a queue wait or scan deadline passed, or the domain
// blocked them), kept to run once more when their domain is idle. A scan dropped again, or
// past the cap, is missed: its request is listed so the user can revisit it.

const MAX_PENDING = 100;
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

export class ScanRetryStore {
  private pending: DroppedScan[] = [];
  private retried = 0;
  private missed = 0;
  private missedRequests: string[] = [];

  /** Records a dropped scan of `input`; `attempt` is 0 for a first scan, 1 for a retry. */
  dropped(input: any, attempt: number): "pending" | "missed" {
    const request = input.request;
    const label = `${request.getMethod?.() ?? "GET"} ${request.getUrl?.() ?? request.getPath?.() ?? ""}`;
    if (attempt > 0 || this.pending.length >= MAX_PENDING) {
      this.missed++;
      this.missedRequests = [label, ...this.missedRequests].slice(0, MAX_MISSED_LISTED);
      return "missed";
    }
    this.pending.push({ input, host: String(request.getHost?.() ?? ""), label });
    return "pending";
  }

  /** Takes the oldest pending scan of each domain `isIdle` accepts. */
  takeReady(isIdle: (host: string) => boolean): DroppedScan[] {
    const ready: DroppedScan[] = [];
    const hosts = new Set<string>();
    this.pending = this.pending.filter((d) => {
      if (hosts.has(d.host) || !isIdle(d.host)) return true;
      hosts.add(d.host);
      ready.push(d);
      return false;
    });
    this.retried += ready.length;
    return ready;
  }

  stats(): ScanDropStats {
    return {
      pending: this.pending.length, retried: this.retried, missed: this.missed,
      missedRequests: [...this.missedRequests],
    };
  }
}

export const scanRetries = new ScanRetryStore();
