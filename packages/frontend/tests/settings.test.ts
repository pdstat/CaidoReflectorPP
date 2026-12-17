import { SETTING_KEYS, SETTINGS, defaultSettings } from "shared/settings";

import { PluginSettings, readStoredSettings } from "#settings";
import type { FrontendSDK } from "#types";

interface FakeCaido {
  sdk: FrontendSDK;
  stored: () => unknown;
  updateSetting: ReturnType<typeof vi.fn>;
}

/** Caido's plugin storage keeps JSON, so the fake round-trips every write through it. */
function fakeCaido(initial: unknown = null): FakeCaido {
  let stored: unknown = initial;
  const updateSetting = vi.fn(() => Promise.resolve());
  const sdk = {
    storage: {
      get: () => stored,
      set: (value: unknown) => {
        stored = JSON.parse(JSON.stringify(value));
        return Promise.resolve();
      },
    },
    backend: { updateSetting },
  } as unknown as FrontendSDK;
  return { sdk, stored: () => stored, updateSetting };
}

describe("readStoredSettings", () => {
  test.each([null, undefined, "x", 1])("uses the defaults for storage holding %j", (stored) => {
    expect(readStoredSettings(stored)).toEqual(defaultSettings());
  });

  test("keeps valid stored values and defaults the missing ones", () => {
    const settings = readStoredSettings({ logLowFindings: true, probeConcurrency: 8 });
    expect(settings.logLowFindings).toBe(true);
    expect(settings.probeConcurrency).toBe(8);
    expect(settings.enabled).toBe(SETTINGS.enabled.default);
  });

  test("defaults a content type list that older versions saved as a Set", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const settings = readStoredSettings({ noSniffContentTypes: {} });
    expect(settings.noSniffContentTypes).toEqual(SETTINGS.noSniffContentTypes.default);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("noSniffContentTypes"));
    warn.mockRestore();
  });

  test("defaults an out-of-range stored limit", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(readStoredSettings({ probeConcurrency: 500 }).probeConcurrency).toBe(2);
    vi.restoreAllMocks();
  });
});

describe("PluginSettings", () => {
  test("a saved content type list survives a reload", async () => {
    const caido = fakeCaido();
    await new PluginSettings(caido.sdk).set("noSniffContentTypes", ["text/html", "text/plain"]);
    const reloaded = new PluginSettings(caido.sdk);
    expect(reloaded.get("noSniffContentTypes")).toEqual(["text/html", "text/plain"]);
  });

  test("applies a setting in the backend before storing it, normalised", async () => {
    const caido = fakeCaido();
    const settings = new PluginSettings(caido.sdk);
    const saved = await settings.set("pathBlocklist", [" /health ", ""]);
    expect(saved).toEqual(["/health"]);
    expect(caido.updateSetting).toHaveBeenCalledWith("pathBlocklist", ["/health"]);
    expect(settings.get("pathBlocklist")).toEqual(["/health"]);
    expect(caido.stored()).toMatchObject({ pathBlocklist: ["/health"] });
  });

  test("rejects an invalid value without calling the backend or storing it", async () => {
    const caido = fakeCaido();
    const settings = new PluginSettings(caido.sdk);
    await expect(settings.set("probeConcurrency", 0)).rejects.toThrow(/Probes in flight/);
    expect(caido.updateSetting).not.toHaveBeenCalled();
    expect(caido.stored()).toBeNull();
    expect(settings.get("probeConcurrency")).toBe(2);
  });

  test("stores nothing when the backend rejects the value", async () => {
    const caido = fakeCaido();
    caido.updateSetting.mockRejectedValueOnce(new Error("backend said no"));
    const settings = new PluginSettings(caido.sdk);
    await expect(settings.set("logLowFindings", true)).rejects.toThrow("backend said no");
    expect(caido.stored()).toBeNull();
    expect(settings.get("logLowFindings")).toBe(false);
  });

  test("sends every stored setting to the backend", async () => {
    const caido = fakeCaido({ logLowFindings: true });
    await new PluginSettings(caido.sdk).sendAllToBackend();
    expect(caido.updateSetting).toHaveBeenCalledTimes(SETTING_KEYS.length);
    expect(caido.updateSetting).toHaveBeenCalledWith("logLowFindings", true);
    expect(caido.updateSetting).toHaveBeenCalledWith(
      "noSniffContentTypes",
      SETTINGS.noSniffContentTypes.default,
    );
  });
});
