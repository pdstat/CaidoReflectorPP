import type { SDK } from "caido:plugin";
import type { Request, Response } from "caido:utils";
import type { DefinePluginPackageSpec } from "@caido/sdk-shared";
import type { PluginSdk } from "#core/caido";
import type { Exchange } from "@pdstat/reflector-core/core/http";
import { retryDroppedScans, run as reflectorRun } from "#reflector++";
import { scanRetries, type ScanDropStats } from "#stores/scanRetryStore";
import { configStore } from "#stores/configStore";
import { isSettingKey, parseSetting, type SettingKey, type SettingValue } from "shared/settings";
import type { ThrottledHost } from "@pdstat/reflector-core/net/probeLimiter";
import { engineStateStore } from "#stores/engineStateStore";

export type API = DefinePluginPackageSpec<{
  manifestId: "reflector";
  api: {
    updateSetting: (key: SettingKey, value: SettingValue) => void;
    getThrottledHosts: () => Promise<ThrottledHost[]>;
    resetThrottledHost: (host: string) => Promise<boolean>;
    getScanDrops: () => Promise<ScanDropStats>;
  };
  events: Record<string, never>;
}>;

/** The frontend is a separate process: check what it sends before applying it. */
function updateSetting(key: unknown, value: unknown): void {
  if (!isSettingKey(key)) {
    throw new TypeError(`Unknown setting ${JSON.stringify(key)}`);
  }
  configStore.set(key, parseSetting(key, value));
}

export function init(sdk: SDK<API>): void {
  sdk.api.register("updateSetting", (_sdk, key: unknown, value: unknown) => {
    updateSetting(key, value);
  });
  sdk.api.register("getThrottledHosts", () =>
    Promise.resolve(engineStateStore.get().limiter.throttledHosts()),
  );
  sdk.api.register("resetThrottledHost", (_sdk, host: string) =>
    Promise.resolve(engineStateStore.get().limiter.resetHost(host)),
  );
  sdk.api.register("getScanDrops", () => Promise.resolve(scanRetries.stats()));
  sdk.events.onInterceptResponse(async (sdk, request: Request, response: Response) => {
    if (!configStore.get("enabled")) {
      return;
    }
    const isWanted = configStore.get("probeOutOfScope") || sdk.requests.inScope(request);
    await onResponse(sdk, { request, response }, isWanted);
  });
}

async function onResponse(sdk: PluginSdk, exchange: Exchange, isWanted: boolean): Promise<void> {
  if (isWanted) {
    // Awaited: Caido stops running this plugin's queued promise jobs once the handler
    // settles, so an unawaited scan stalls at its next await until another event arrives.
    await reflectorRun(exchange, sdk).catch((error: unknown) => {
      const url = exchange.request.getUrl();
      sdk.console.error(`[Reflector++] Scan failed for ${url}: ${String(error)}`);
    });
  }
  await retryDroppedScans(sdk);
}
