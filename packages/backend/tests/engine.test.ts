import { createEngine, type EngineConfig } from "#core/engine";
import { standardHooks } from "#core/hooks";
import type { Exchange, ProbeSpec } from "#core/http";
import { DEFAULT_ENGINE_OPTIONS } from "#core/options";
import { createEngineState } from "#core/state";
import { CAIDO_CAPABILITIES, type TransportSendOptions } from "#core/transport";
import { fakeExchange, fakeRequest, fakeResponse } from "#fakes/caido";

// A page that echoes `q` into its HTML; each send is recorded.
function echoPage(query: string) {
  const value = decodeURIComponent(/(?:^|&)q=([^&]*)/.exec(query)?.[1] ?? "");
  return fakeResponse({
    body: `<html><body><p>${value}</p></body></html>`,
    headers: { "Content-Type": ["text/html"] },
  });
}

function setup(host: string) {
  const sent: Array<{ spec: ProbeSpec; options: TransportSendOptions }> = [];
  const config: EngineConfig = {
    options: DEFAULT_ENGINE_OPTIONS,
    transport: {
      capabilities: CAIDO_CAPABILITIES,
      send: (spec, options) => {
        sent.push({ spec, options });
        return Promise.resolve(fakeExchange(echoPage(spec.getQuery())));
      },
    },
    hooks: standardHooks(() => undefined),
    state: createEngineState(() => ({ concurrency: 4, rps: 0 })),
  };
  const exchange: Exchange = {
    request: fakeRequest({ url: `http://${host}/search?q=hello1234` }),
    response: echoPage("q=hello1234"),
  };
  return { engine: createEngine(config), exchange, sent };
}

describe("engine.scan", () => {
  test("probes through the transport with the scan's signal and returns the reflections", async () => {
    const { engine, exchange, sent } = setup("complete.example");
    const result = await engine.scan(exchange, { shouldIncludeUnconfirmed: false });
    expect(result.status).toBe("complete");
    expect(result.status === "complete" && result.reflections.map((param) => param.name)).toEqual(
      expect.arrayContaining(["q"]),
    );
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every(({ options }) => !options.signal.aborted)).toBe(true);
  });

  test("a host signal aborted before the scan sends nothing and aborts it", async () => {
    const { engine, exchange, sent } = setup("early.example");
    const host = new AbortController();
    host.abort();
    const result = await engine.scan(exchange, {
      shouldIncludeUnconfirmed: false,
      signal: host.signal,
    });
    expect(result).toMatchObject({ status: "aborted", reason: "aborted by the host" });
    expect(sent).toHaveLength(0);
  });

  test("a host signal aborted mid-scan aborts the scan", async () => {
    const { engine, exchange, sent } = setup("late.example");
    const host = new AbortController();
    const pending = engine.scan(exchange, { shouldIncludeUnconfirmed: false, signal: host.signal });
    host.abort();
    expect(await pending).toMatchObject({ status: "aborted", reason: "aborted by the host" });
    expect(sent.every(({ options }) => options.signal.aborted)).toBe(true);
  });
});
