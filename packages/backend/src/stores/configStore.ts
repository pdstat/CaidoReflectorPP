import { defaultSettings, parseSetting, type SettingKey, type Settings } from "shared/settings";
import type { EngineOptions } from "@pdstat/reflector-core/core/options";

/**
 * The settings in force: the shared defaults until the frontend sends the user's own at startup.
 */
class ConfigStore {
  private readonly values: Settings = defaultSettings();

  private isCheckingRequestHeaders = true;

  private isCheckingPathSegments = true;

  get<Key extends SettingKey>(key: Key): Settings[Key] {
    return this.values[key];
  }

  /**
   * @throws TypeError or RangeError when the value fails the setting's check in shared/settings.
   */
  set<Key extends SettingKey>(key: Key, value: Settings[Key]): void {
    this.values[key] = parseSetting(key, value);
  }

  /** The engine options the settings stand for, read once per scan. */
  engineOptions(): EngineOptions {
    return {
      extendedProbes: this.values.extendedProbes,
      checkJsResponseReflections: this.values.checkJsResponseReflections,
      checkResponseHeaderReflections: this.values.checkResponseHeaderReflections,
      checkRequestHeaderReflections: this.isCheckingRequestHeaders,
      checkPathSegmentReflections: this.isCheckingPathSegments,
      noSniffContentTypes: [...this.values.noSniffContentTypes],
    };
  }

  // Not user settings: tests switch these sources off to isolate the others.
  getCheckRequestHeaderReflections(): boolean {
    return this.isCheckingRequestHeaders;
  }

  setCheckRequestHeaderReflections(isChecking: boolean): void {
    this.isCheckingRequestHeaders = isChecking;
  }

  getCheckPathSegmentReflections(): boolean {
    return this.isCheckingPathSegments;
  }

  setCheckPathSegmentReflections(isChecking: boolean): void {
    this.isCheckingPathSegments = isChecking;
  }
}

export const configStore = new ConfigStore();
