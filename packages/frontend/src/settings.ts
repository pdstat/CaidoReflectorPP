import {
  SETTING_KEYS,
  defaultSettings,
  parseSetting,
  type SettingKey,
  type Settings,
} from "shared/settings";

import type { FrontendSDK } from "#types";

function readStoredValue<Key extends SettingKey>(
  settings: Settings,
  key: Key,
  stored: Partial<Record<Key, unknown>>,
): void {
  if (stored[key] === undefined) {
    return;
  }
  try {
    settings[key] = parseSetting(key, stored[key]);
  } catch (error) {
    console.warn(`[Reflector++] Ignoring the stored ${key}: ${String(error)}. Using the default.`);
  }
}

/**
 * Reads settings saved by any version of the plugin. A value that is missing or fails its check,
 * such as a content type list saved as a Set (which JSON storage turned into {}), gets the default.
 */
export function readStoredSettings(stored: unknown): Settings {
  const settings = defaultSettings();
  if (typeof stored !== "object" || stored === null) {
    return settings;
  }
  for (const key of SETTING_KEYS) {
    readStoredValue(settings, key, stored as Record<string, unknown>);
  }
  return settings;
}

/** The user's settings: kept in Caido's plugin storage and applied in the backend. */
export class PluginSettings {
  private readonly values: Settings;

  constructor(private readonly sdk: FrontendSDK) {
    this.values = readStoredSettings(sdk.storage.get());
  }

  public get<Key extends SettingKey>(key: Key): Settings[Key] {
    return this.values[key];
  }

  /**
   * Applies a setting in the backend, then stores it.
   *
   * @returns The value in force, normalised by the setting's check.
   * @throws Error with a message naming the setting when the value fails its check; nothing is
   *   applied or stored then.
   */
  public async set<Key extends SettingKey>(key: Key, value: Settings[Key]): Promise<Settings[Key]> {
    const checked = parseSetting(key, value);
    await this.sdk.backend.updateSetting(key, checked);
    this.values[key] = checked;
    await this.sdk.storage.set(this.values);
    return checked;
  }

  /** Sends every setting to the backend, which starts from the defaults each time it loads. */
  public async sendAllToBackend(): Promise<void> {
    await Promise.all(
      SETTING_KEYS.map((key) => this.sdk.backend.updateSetting(key, this.values[key])),
    );
  }
}
