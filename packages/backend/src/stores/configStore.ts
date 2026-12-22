import { defaultSettings, parseSetting, type SettingKey, type Settings } from "shared/settings";
import {
  DEFAULT_EXTENSIONS,
  type EngineOptions,
  type Extension,
  HEADER_CHECK_ID,
  HEADER_SOURCE_ID,
  PATH_SOURCE_ID,
} from "@pdstat/reflector-core";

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
      noSniffContentTypes: [...this.values.noSniffContentTypes],
    };
  }

  /** The engine's extensions but those the settings switch off, read once per scan. */
  extensions(): Extension[] {
    const isRunById: Readonly<Record<string, boolean>> = {
      [HEADER_CHECK_ID]: this.values.checkResponseHeaderReflections,
      [HEADER_SOURCE_ID]: this.isCheckingRequestHeaders,
      [PATH_SOURCE_ID]: this.isCheckingPathSegments,
    };
    return DEFAULT_EXTENSIONS.filter((extension) => isRunById[extension.id] ?? true);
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
