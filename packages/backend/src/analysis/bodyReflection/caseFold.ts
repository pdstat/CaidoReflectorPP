// For a value the server upper-cases. Probe markers are lowercase, so the probe analysis reads
// each probe response lower-cased and finds the markers as it would on a server that echoes
// them as sent. Only the body is folded: codes, headers and the request stay as they are.

import type { Exchange, ProbeSpec } from "#core/caido";
import type { ScanSdk } from "#net/probeLimiter";

// `target` with `key` replaced by `value`; its other methods stay bound to `target`.
function withMember<T extends object>(target: T, key: string, value: unknown): T {
  return new Proxy(target, {
    get(target, k): unknown {
      if (k === key) {
        return value;
      }
      const member = Reflect.get(target, k);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

function lowerCasedProbe(probe: Exchange): Exchange {
  const body = probe.response.getBody();
  if (!body) {
    return probe;
  }
  const text = body.toText().toLowerCase();
  const folded = { toText: () => text };
  return withMember(
    probe,
    "response",
    withMember(probe.response, "getBody", () => folded),
  );
}

/**
 * An SDK whose sent requests come back with their response body lower-cased.
 *
 * Args:
 *   sdk: the scan's SDK; probes still go out through its `requests.send`.
 */
export function withLowerCasedProbes(sdk: ScanSdk): ScanSdk {
  function send(spec: ProbeSpec): Promise<Exchange> {
    return sdk.requests.send(spec).then(lowerCasedProbe);
  }
  return withMember(sdk, "requests", withMember(sdk.requests, "send", send));
}
