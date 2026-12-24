import { ScanRetryStore } from "#stores/scanRetryStore";

function input(host: string, path = "/p", method = "GET") {
  return {
    request: {
      getHost: () => host,
      getMethod: () => method,
      getUrl: () => `https://${host}${path}`,
    },
  };
}

describe("ScanRetryStore", () => {
  test("a first drop waits to retry; a dropped retry is missed and listed", () => {
    const store = new ScanRetryStore();
    expect(store.dropped(input("a.com"), 0)).toBe("pending");
    expect(store.stats()).toEqual({ pending: 1, retried: 0, missed: 0, missedRequests: [] });
    expect(store.dropped(input("a.com", "/again", "POST"), 1)).toBe("missed");
    expect(store.stats()).toEqual({
      pending: 1,
      retried: 0,
      missed: 1,
      missedRequests: ["POST https://a.com/again"],
    });
  });

  test("takes the oldest pending scan of each idle domain, one per domain", () => {
    const store = new ScanRetryStore();
    store.dropped(input("a.com", "/1"), 0);
    store.dropped(input("a.com", "/2"), 0);
    store.dropped(input("b.com", "/1"), 0);
    store.dropped(input("c.com", "/1"), 0);
    const ready = store.takeReady((host) => host !== "c.com");
    expect(ready.map((dropped) => dropped.label)).toEqual([
      "GET https://a.com/1",
      "GET https://b.com/1",
    ]);
    expect(store.stats()).toMatchObject({ pending: 2, retried: 2 });
    expect(store.takeReady(() => true).map((dropped) => dropped.label)).toEqual([
      "GET https://a.com/2",
      "GET https://c.com/1",
    ]);
    expect(store.takeReady(() => true)).toEqual([]);
    expect(store.stats()).toMatchObject({ pending: 0, retried: 4 });
  });

  test("gives back what the dropped scan had confirmed", () => {
    const found = [
      {
        name: "q",
        matches: [],
        context: "html",
        source: "URL" as const,
        severity: "high" as const,
        confirmed: true,
      },
    ];
    const store = new ScanRetryStore();
    store.dropped(input("a.com"), 0, found);
    expect(store.takeReady(() => true).map((dropped) => dropped.found)).toEqual([found]);
  });

  test("past 100 pending, a drop is missed rather than queued", () => {
    const store = new ScanRetryStore();
    for (let i = 0; i < 100; i++) {
      expect(store.dropped(input(`h${String(i)}.com`), 0)).toBe("pending");
    }
    expect(store.dropped(input("over.com"), 0)).toBe("missed");
    expect(store.stats()).toMatchObject({
      pending: 100,
      missed: 1,
      missedRequests: ["GET https://over.com/p"],
    });
  });

  test("one domain holds at most 10 pending scans, counting its subdomains", () => {
    const store = new ScanRetryStore();
    for (let i = 0; i < 5; i++) {
      expect(store.dropped(input("a.com", `/${String(i)}`), 0)).toBe("pending");
    }
    for (let i = 0; i < 5; i++) {
      expect(store.dropped(input("cdn.a.com", `/${String(i)}`), 0)).toBe("pending");
    }
    expect(store.dropped(input("www.a.com", "/over"), 0)).toBe("missed");
    expect(store.dropped(input("b.com"), 0)).toBe("pending");
    expect(store.stats()).toMatchObject({
      pending: 11,
      missed: 1,
      missedRequests: ["GET https://www.a.com/over"],
    });
  });

  test("a request already pending is not queued twice", () => {
    const store = new ScanRetryStore();
    expect(store.dropped(input("a.com"), 0)).toBe("pending");
    expect(store.dropped(input("a.com"), 0)).toBe("pending");
    expect(store.dropped(input("a.com", "/p", "POST"), 0)).toBe("pending");
    expect(store.stats()).toMatchObject({ pending: 2, missed: 0 });
  });

  test("lists the 50 newest missed requests, newest first, but counts them all", () => {
    const store = new ScanRetryStore();
    for (let i = 0; i < 60; i++) {
      store.dropped(input("a.com", `/${String(i)}`), 1);
    }
    const { missed, missedRequests } = store.stats();
    expect(missed).toBe(60);
    expect(missedRequests).toHaveLength(50);
    expect(missedRequests[0]).toBe("GET https://a.com/59");
    expect(missedRequests[49]).toBe("GET https://a.com/10");
  });

  test("stats are a copy", () => {
    const store = new ScanRetryStore();
    store.dropped(input("a.com"), 1);
    store.stats().missedRequests.push("x");
    expect(store.stats().missedRequests).toEqual(["GET https://a.com/p"]);
  });
});
