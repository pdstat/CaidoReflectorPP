import {
  ProbeSendError,
  modifyAmbiguousParameters,
  sendProbe,
} from "#analysis/bodyReflection/probes";
import type { RequestParameter } from "#core/types";
import { ScanAbortedError, isScanAborted } from "#net/probeLimiter";
import { engineStateStore } from "#stores/engineStateStore";
import type { Exchange, ProbeSpec } from "#core/http";
import type { ScanSdk } from "#net/probeLimiter";
import { fakeExchange, fakeRequest, fakeResponse, fakeScanSdk, fakeSpec } from "#fakes/caido";

function listUrl(host: string): string {
  return `http://${host}/list?page=1`;
}

function makeSpec(host: string): ProbeSpec {
  return fakeSpec({ url: listUrl(host) });
}

function failingSdk(failure: Error): ScanSdk {
  return fakeScanSdk(() => Promise.reject(failure));
}

function pageParam(): RequestParameter {
  return { key: "page", value: "1", source: "URL", method: "GET", code: 200 };
}

function ambiguousInput(host: string): Exchange {
  return fakeExchange(
    fakeResponse({ body: "<p>list</p>", headers: { "Content-Type": "text/html" } }),
    fakeRequest({ url: listUrl(host) }),
  );
}

describe("sendProbe failures", () => {
  test("a scan abort passes through unchanged and is still recognised", async () => {
    const abort = new ScanAbortedError("deadline passed");
    const sent = sendProbe(failingSdk(abort), makeSpec("a.test"), [pageParam()]);
    const caught: unknown = await sent.catch((error: unknown) => error);
    expect(caught).toBe(abort);
    expect(isScanAborted(caught)).toBe(true);
  });

  test("any other failure becomes a ProbeSendError that is not a scan abort", async () => {
    const cause = new Error("connection reset");
    const sent = sendProbe(failingSdk(cause), makeSpec("b.test"), [pageParam()]);
    const caught: unknown = await sent.catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(ProbeSendError);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).toMatchObject({
      message: "sendProbe threw error: Error: connection reset",
      cause,
    });
    expect(isScanAborted(caught)).toBe(false);
  });
});

describe("modifyAmbiguousParameters on a failing probe", () => {
  test("an aborted scan is rethrown and does not blocklist the param", async () => {
    const abort = new ScanAbortedError("circuit open");
    const input = ambiguousInput("c.test");
    const run = modifyAmbiguousParameters(failingSdk(abort), input, [pageParam()]);
    await expect(run).rejects.toBe(abort);
    expect(
      engineStateStore.get().erroredParams.paramErrored("http://c.test/list", pageParam()),
    ).toBe(false);
  });

  test("a failed probe that was not aborted blocklists the param", async () => {
    const input = ambiguousInput("d.test");
    const sdk = failingSdk(new Error("timeout"));
    const result = await modifyAmbiguousParameters(sdk, input, [pageParam()]);
    expect(result[0]).toBe(input);
    const [, params, own] = result;
    expect(params[0]?.value).toBe("1");
    expect(own).toHaveLength(0);
    expect(
      engineStateStore.get().erroredParams.paramErrored("http://d.test/list", pageParam()),
    ).toBe(true);
  });
});
