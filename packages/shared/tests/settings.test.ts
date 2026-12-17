import {
  BOOLEAN_SETTING_KEYS,
  SETTING_KEYS,
  SETTINGS,
  defaultSettings,
  isSettingKey,
  parseSetting,
} from "shared/settings";

describe("defaultSettings", () => {
  test("has every setting at its default, and each default passes its own check", () => {
    const defaults = defaultSettings();
    expect(Object.keys(defaults)).toEqual(SETTING_KEYS);
    for (const key of SETTING_KEYS) {
      expect(defaults[key]).toEqual(SETTINGS[key].default);
      expect(parseSetting(key, defaults[key])).toEqual(defaults[key]);
    }
  });

  test("lists each default content type once", () => {
    const types = SETTINGS.noSniffContentTypes.default;
    expect(new Set(types).size).toBe(types.length);
  });
});

test("BOOLEAN_SETTING_KEYS holds exactly the on/off settings", () => {
  expect(BOOLEAN_SETTING_KEYS).toEqual(
    SETTING_KEYS.filter((key) => typeof SETTINGS[key].default === "boolean"),
  );
  expect(BOOLEAN_SETTING_KEYS).toContain("enabled");
});

describe("isSettingKey", () => {
  test.each(["enabled", "probeRatePerSecond"])("accepts %s", (key) => {
    expect(isSettingKey(key)).toBe(true);
  });

  test.each(["toString", "constructor", "", "Enabled", 1, undefined])("rejects %j", (key) => {
    expect(isSettingKey(key)).toBe(false);
  });
});

describe("parseSetting", () => {
  test.each([true, false])("accepts boolean %s", (isOn) => {
    expect(parseSetting("enabled", isOn)).toBe(isOn);
  });

  test.each(["true", 1, null, undefined])("rejects %j for a boolean", (value) => {
    expect(() => parseSetting("enabled", value)).toThrow(/"Enable scanning" must be true or false/);
  });

  test.each([1, 50, 8])("accepts concurrency %d", (value) => {
    expect(parseSetting("probeConcurrency", value)).toBe(value);
  });

  test.each([0, 51, 2.5, -1, Number.NaN, Number.POSITIVE_INFINITY, "2", null])(
    "rejects concurrency %j",
    (value) => {
      expect(() => parseSetting("probeConcurrency", value)).toThrow(
        /"Probes in flight per domain" must be an integer from 1 to 50/,
      );
    },
  );

  test.each([0, 2.5, 1000])("accepts rate %d", (value) => {
    expect(parseSetting("probeRatePerSecond", value)).toBe(value);
  });

  test.each([-1, 1000.5, Number.NaN])("rejects rate %j", (value) => {
    expect(() => parseSetting("probeRatePerSecond", value)).toThrow(/must be a number from 0/);
  });

  test("trims list entries and drops blanks and repeats", () => {
    expect(parseSetting("pathBlocklist", [" /a ", "", "/b", "/a", "  "])).toEqual(["/a", "/b"]);
  });

  test("keeps an empty path blocklist empty", () => {
    expect(parseSetting("pathBlocklist", [])).toEqual([]);
  });

  test("reads an empty content type list as the default list", () => {
    expect(parseSetting("noSniffContentTypes", ["", " "])).toEqual(
      SETTINGS.noSniffContentTypes.default,
    );
  });

  test.each([{}, "text/html", [1], null])("rejects %j for a list", (value) => {
    expect(() => parseSetting("noSniffContentTypes", value)).toThrow(
      /"Content Types" must be a list of strings/,
    );
  });
});
