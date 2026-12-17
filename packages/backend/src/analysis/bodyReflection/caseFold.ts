// For a value the server upper-cases. Probe markers are lowercase, so the probe analysis reads
// each probe response lower-cased and finds the markers as it would on a server that echoes
// them as sent. Only the body is folded: codes, headers and the request stay as they are.

// `target` with `key` replaced by `value`; its other methods stay bound to `target`.
function withMember<T extends object>(target: T, key: string, value: unknown): T {
  return new Proxy(target, {
    get(t, k) {
      if (k === key) {
        return value;
      }
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

function lowerCasedProbe(probe: any): any {
  const body = probe?.response?.getBody?.();
  if (!body) {
    return probe;
  }
  const text = (body.toText() ?? "").toLowerCase();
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
export function withLowerCasedProbes<T extends { requests: any }>(sdk: T): T {
  const send = (...args: unknown[]) => sdk.requests.send(...args).then(lowerCasedProbe);
  return withMember(sdk, "requests", withMember(sdk.requests, "send", send));
}
