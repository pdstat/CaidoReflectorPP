import {
  CAIDO_CAPABILITIES,
  createEngine,
  createEngineState,
  DEFAULT_ENGINE_OPTIONS,
  DEFAULT_EXTENSIONS,
  standardHooks,
} from "@pdstat/reflector-core";
import { BOOLEAN_SETTING_KEYS, SETTING_KEYS, SETTINGS } from "shared/settings";

import { configStore } from "#stores/configStore";

describe("configStore defaults", () => {
  test.each(SETTING_KEYS)("%s starts at its shared default", (key) => {
    expect(configStore.get(key)).toEqual(SETTINGS[key].default);
  });

  test("scans the default content types before the frontend sends any", () => {
    expect(configStore.get("noSniffContentTypes")).toContain("text/html");
  });
});

describe("configStore engine options", () => {
  afterEach(() => {
    configStore.set("extendedProbes", true);
  });

  test("start at the engine's defaults", () => {
    expect(configStore.engineOptions()).toEqual(DEFAULT_ENGINE_OPTIONS);
  });

  test("follow a changed setting", () => {
    configStore.set("extendedProbes", false);
    expect(configStore.engineOptions().extendedProbes).toBe(false);
  });

  test("give each scan its own content-type list", () => {
    const options = configStore.engineOptions();
    expect(options.noSniffContentTypes).not.toBe(configStore.get("noSniffContentTypes"));
  });
});

describe("configStore extensions", () => {
  afterEach(() => {
    configStore.set("checkResponseHeaderReflections", true);
    configStore.setCheckRequestHeaderReflections(true);
    configStore.setCheckPathSegmentReflections(true);
  });

  function leftOut(): string[] {
    const kept = new Set(configStore.extensions().map((extension) => extension.id));
    return DEFAULT_EXTENSIONS.map((extension) => extension.id).filter((each) => !kept.has(each));
  }

  test("are all the engine's own by default", () => {
    expect(configStore.extensions()).toEqual(DEFAULT_EXTENSIONS);
  });

  test("leave out only response headers when their setting is off, a list the engine takes", () => {
    configStore.set("checkResponseHeaderReflections", false);
    expect(leftOut()).toEqual(["responseHeaders"]);
    expect(() =>
      createEngine({
        options: configStore.engineOptions(),
        transport: { capabilities: CAIDO_CAPABILITIES, send: vi.fn() },
        hooks: standardHooks(vi.fn()),
        state: createEngineState(() => ({ concurrency: 1, rps: 0 })),
        extensions: configStore.extensions(),
      }),
    ).not.toThrow();
  });

  test("leave out the request sources the test flags switch off", () => {
    configStore.setCheckRequestHeaderReflections(false);
    configStore.setCheckPathSegmentReflections(false);
    expect(leftOut()).toEqual(["header", "path"]);
  });
});

describe("configStore probe limits", () => {
  afterEach(() => {
    configStore.set("probeConcurrency", 2);
    configStore.set("probeRatePerSecond", 5);
  });

  test("accepts valid values, including rate 0 (uncapped)", () => {
    configStore.set("probeConcurrency", 8);
    configStore.set("probeRatePerSecond", 0);
    expect(configStore.get("probeConcurrency")).toBe(8);
    expect(configStore.get("probeRatePerSecond")).toBe(0);
    configStore.set("probeRatePerSecond", 2.5);
    expect(configStore.get("probeRatePerSecond")).toBe(2.5);
  });

  test.each([0, -1, 1.5, 51, Number.NaN])(
    "rejects concurrency %s and keeps the old value",
    (value) => {
      expect(() => {
        configStore.set("probeConcurrency", value);
      }).toThrow(/Probes in flight per domain/);
      expect(configStore.get("probeConcurrency")).toBe(2);
    },
  );

  test.each([-1, 1001, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects rate %s and keeps the old value",
    (value) => {
      expect(() => {
        configStore.set("probeRatePerSecond", value);
      }).toThrow(/Requests per second/);
      expect(configStore.get("probeRatePerSecond")).toBe(5);
    },
  );
});

describe("configStore settings set from the UI", () => {
  test.each(BOOLEAN_SETTING_KEYS)("%s round-trips", (key) => {
    const isBefore = configStore.get(key);
    configStore.set(key, !isBefore);
    expect(configStore.get(key)).toBe(!isBefore);
    configStore.set(key, isBefore);
    expect(configStore.get(key)).toBe(isBefore);
  });

  test("the path blocklist round-trips, trimmed", () => {
    const before = configStore.get("pathBlocklist");
    configStore.set("pathBlocklist", [" /logout", "*.png", ""]);
    expect(configStore.get("pathBlocklist")).toEqual(["/logout", "*.png"]);
    configStore.set("pathBlocklist", before);
  });

  test("a wrongly typed value is rejected", () => {
    expect(() => {
      configStore.set("enabled", "yes" as unknown as boolean);
    }).toThrow(/"Enable scanning" must be true or false/);
    expect(configStore.get("enabled")).toBe(true);
  });
});
