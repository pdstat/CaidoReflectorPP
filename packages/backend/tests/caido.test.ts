import { caidoTransport, type PluginSdk } from "#core/caido";
import { CAIDO_CAPABILITIES } from "@pdstat/reflector-core/core/transport";
import { SEND_TIMEOUTS } from "@pdstat/reflector-core/net/probeLimiter";
import { fakeExchange, fakeResponse, fakeSpec } from "@pdstat/reflector-core/testing/fakes/caido";

describe("caidoTransport", () => {
  test("sends through Caido with the timeouts only, as Caido's capabilities", async () => {
    const send = vi.fn(() => Promise.resolve(fakeExchange(fakeResponse({ code: 200 }))));
    const raw: PluginSdk = {
      console: { log: vi.fn(), error: vi.fn() },
      requests: { send },
      findings: { create: vi.fn() },
    };
    const transport = caidoTransport(raw);
    const signal = new AbortController().signal;
    await transport.send(fakeSpec({ url: "https://x.com/" }), { signal, timeouts: SEND_TIMEOUTS });
    expect(send).toHaveBeenCalledWith(expect.anything(), { timeouts: SEND_TIMEOUTS });
    expect(transport.capabilities).toBe(CAIDO_CAPABILITIES);
  });
});
