import type { Caido } from "@caido/sdk-frontend";
import type { API } from "backend";
import { PluginSettings } from "#settings";

export type FrontendSDK = Caido<API>;

interface PluginContext {
  sdk: FrontendSDK;
  settings: PluginSettings;
}

let context: PluginContext | undefined;

/** Keeps the SDK and the user's settings for the views; `init` calls it once at load. */
export function initPluginContext(sdk: FrontendSDK): void {
  context = { sdk, settings: new PluginSettings(sdk) };
}

function currentContext(): PluginContext {
  if (!context) {
    throw new Error("[Reflector++] The plugin context was read before initPluginContext ran.");
  }
  return context;
}

export function pluginSdk(): FrontendSDK {
  return currentContext().sdk;
}

export function pluginSettings(): PluginSettings {
  return currentContext().settings;
}
