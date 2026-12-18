import type * as Types from "#types";
import type { FrontendSDK } from "#types";

type TypesModule = typeof Types;

/** The context is module state, so each test loads a fresh copy of the module. */
async function freshTypes(): Promise<TypesModule> {
  vi.resetModules();
  return import("#types");
}

function fakeSdk(): FrontendSDK {
  return { storage: { get: () => null } } as unknown as FrontendSDK;
}

describe("plugin context", () => {
  test("reading the SDK before init fails with the reason", async () => {
    const { pluginSdk } = await freshTypes();
    expect(() => pluginSdk()).toThrow(/before initPluginContext ran/);
  });

  test("reading the settings before init fails with the reason", async () => {
    const { pluginSettings } = await freshTypes();
    expect(() => pluginSettings()).toThrow(/before initPluginContext ran/);
  });

  test("init keeps the SDK and loads the stored settings", async () => {
    const { initPluginContext, pluginSdk, pluginSettings } = await freshTypes();
    const sdk = fakeSdk();
    initPluginContext(sdk);
    expect(pluginSdk()).toBe(sdk);
    expect(pluginSettings().get("enabled")).toBeTypeOf("boolean");
  });
});
