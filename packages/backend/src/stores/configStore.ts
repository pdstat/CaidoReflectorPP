import { defaultSettings, parseSetting, type SettingKey, type Settings } from "shared/settings";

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
