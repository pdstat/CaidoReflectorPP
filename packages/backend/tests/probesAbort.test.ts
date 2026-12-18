import {
  ProbeSendError,
  modifyAmbiguousParameters,
  sendProbe,
} from "#analysis/bodyReflection/probes";
import type { RequestParameter } from "#core/types";
import { ScanAbortedError, isScanAborted } from "#net/probeLimiter";
import { errorParamsStore } from "#stores/errorStore";

interface QuerySpec {
  getQuery(): string;
  setQuery(query: string): void;
  getHost(): string;
  getPath(): string;
  getTls(): boolean;
}

function makeSpec(host: string): QuerySpec {
  let query = "page=1";
  return {
    getQuery: (): string => query,
    setQuery: (next: string): void => {
      query = next;
    },
    getHost: (): string => host,
    getPath: (): string => "/list",
    getTls: (): boolean => false,
  };
}

function failingSdk(failure: Error) {
  return {
    console: { log: (): void => undefined },
    requests: {
      send: (): Promise<never> => Promise.reject(failure),
    },
  };
}

function pageParam(): RequestParameter {
  return { key: "page", value: "1", source: "URL", method: "GET", code: 200 };
}

function ambiguousInput(host: string) {
  return {
    request: { toSpec: (): QuerySpec => makeSpec(host) },
    response: {
      getBody: () => ({ toText: (): string => "<p>list</p>" }),
      getCode: (): number => 200,
      getHeader: (name: string): string | undefined =>
        name === "Content-Type" ? "text/html" : undefined,
    },
  };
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
    expect(errorParamsStore.get().paramErrored("http://c.test/list", pageParam())).toBe(false);
  });

  test("a failed probe that was not aborted blocklists the param", async () => {
    const input = ambiguousInput("d.test");
    const sdk = failingSdk(new Error("timeout"));
    const result = await modifyAmbiguousParameters(sdk, input, [pageParam()]);
    expect(result[0]).toBe(input);
    const [, params, own] = result;
    expect(params[0]?.value).toBe("1");
    expect(own).toHaveLength(0);
    expect(errorParamsStore.get().paramErrored("http://d.test/list", pageParam())).toBe(true);
  });
});
