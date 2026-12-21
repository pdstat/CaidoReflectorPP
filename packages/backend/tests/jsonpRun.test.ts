import { run } from "#reflector++";
import { configStore } from "#stores/configStore";
import type { FindingSpec } from "#core/caido";
import type { Exchange, ProbeSpec } from "@pdstat/reflector-core/core/http";
import {
  fakeExchange,
  fakeRequest,
  fakeResponse,
} from "@pdstat/reflector-core/testing/fakes/caido";
import { DEFAULT_NO_SNIFF_CONTENT_TYPES } from "@pdstat/reflector-core/testing/replay/replayHarness";

// The plugin's run() turns a JSONP callback found earlier into a finding once a page whose CSP
// allows it is scanned (analysis/jsonp.ts holds the correlation).

function identifier(value: string) {
  return value.replace(/[^\w.]/g, "");
}

describe("run() reports a callback when a CSP allowing it turns up", () => {
  beforeAll(() => {
    configStore.set("noSniffContentTypes", DEFAULT_NO_SNIFF_CONTENT_TYPES);
    configStore.setCheckRequestHeaderReflections(false);
    configStore.set("probeRatePerSecond", 0);
  });

  function response(body: string, headers: Record<string, string>) {
    return fakeResponse({ body, headers });
  }
  function request(host: string, path: string, query: string) {
    return fakeRequest({ url: `https://${host}${path}?${query}` });
  }
  function sdk() {
    return {
      console: { log: vi.fn(), error: vi.fn() },
      requests: {
        send: vi.fn((spec: ProbeSpec): Promise<Exchange> => {
          const callbackName = identifier(
            decodeURIComponent(/callback=([^&]*)/.exec(spec.getQuery())?.[1] ?? ""),
          );
          return Promise.resolve(
            fakeExchange(
              response(`${callbackName}({"a":1})`, { "Content-Type": "application/javascript" }),
            ),
          );
        }),
      },
      findings: {
        create: vi.fn((_spec: FindingSpec): Promise<undefined> => Promise.resolve(undefined)),
      },
    };
  }

  test("the JSONP finding first, then a second one when another origin's CSP allows it", async () => {
    const sdkStub = sdk();
    const jsonp = request("api8.test", "/jsonp", "callback=cbfn123");
    await run(
      {
        request: jsonp,
        response: response('cbfn123({"a":1})', { "Content-Type": "application/javascript" }),
      },
      sdkStub,
    );
    expect(sdkStub.findings.create).toHaveBeenCalledTimes(1);
    expect(sdkStub.findings.create.mock.calls[0]?.[0].description).toContain(
      '"gadgetType":"jsonp-callback"',
    );

    const page = request("app8.test", "/", "");
    await run(
      {
        request: page,
        response: response("<p>hi</p>", {
          "Content-Type": "text/html",
          "Content-Security-Policy": "script-src https://api8.test",
        }),
      },
      sdkStub,
    );
    expect(sdkStub.findings.create).toHaveBeenCalledTimes(2);
    const second = sdkStub.findings.create.mock.calls[1]?.[0];
    expect(second?.request).toBe(jsonp);
    expect(second?.description).toContain("JSONP Callback (CSP bypass)");
    expect(second?.description).toContain('"cspBypassFor":["https://app8.test"]');
  });
});
