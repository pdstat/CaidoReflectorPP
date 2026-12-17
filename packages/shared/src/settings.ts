/**
 * The settings a user changes on the settings page, one row each (docs/adr/0008). The frontend
 * stores them and the backend applies them; both read their defaults and checks from here.
 */

interface BooleanSetting {
  readonly kind: "boolean";
  readonly default: boolean;
  readonly label: string;
}

interface NumberSetting {
  readonly kind: "number";
  readonly default: number;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly isInteger: boolean;
}

interface ListSetting {
  readonly kind: "list";
  readonly default: readonly string[];
  readonly label: string;
  readonly description: string;
  /** An empty list stands for the default rather than for nothing. */
  readonly isEmptyDefault: boolean;
}

type SettingDefinition = BooleanSetting | NumberSetting | ListSetting;

const MAX_PROBE_CONCURRENCY = 50;
const MAX_PROBE_RATE_PER_SECOND = 1000;

export const SETTINGS = {
  enabled: { kind: "boolean", default: true, label: "Enable scanning" },
  probeOutOfScope: { kind: "boolean", default: false, label: "Probe out of scope requests" },
  checkResponseHeaderReflections: {
    kind: "boolean",
    default: true,
    label: "Check for reflections in response headers",
  },
  checkJsResponseReflections: {
    kind: "boolean",
    default: true,
    label: "Check for reflections in JavaScript responses (JSONP)",
  },
  logUnconfirmedFindings: {
    kind: "boolean",
    default: false,
    label: "Log unconfirmed (encoded) findings",
  },
  logLowFindings: { kind: "boolean", default: false, label: "Log low severity findings" },
  logGadgetFindings: {
    kind: "boolean",
    default: true,
    label: "Log gadget findings (chain primitives, even when low)",
  },
  // Meaning probes beyond character survival (docs/reflection-gap-plan.md, Q23), such as the
  // javascript: scheme ladder.
  extendedProbes: {
    kind: "boolean",
    default: true,
    label:
      "Extended probes (meaning probes, e.g. javascript: scheme variants; off = character " +
      "probes only)",
  },
  noSniffContentTypes: {
    kind: "list",
    default: [
      "text/html",
      "application/xhtml+xml",
      "application/xml",
      "text/xml",
      "application/rss+xml",
      "application/atom+xml",
      "image/svg+xml",
      "text/xsl",
      "application/vnd.wap.xhtml+xml",
      "multipart/x-mixed-replace",
      "application/rdf+xml",
      "application/mathml+xml",
      "application/json",
      "text/vtt",
      "text/cache-manifest",
      "model/vnd.usdz+zip",
      "video/mp2t",
      "text/x-component",
    ],
    label: "Content Types",
    description: "Content-Type mime response headers that will be checked for reflected values",
    isEmptyDefault: true,
  },
  pathBlocklist: {
    kind: "list",
    default: [],
    label: "Path Blocklist",
    description: "Regex patterns matched against URL paths. One per line.",
    isEmptyDefault: false,
  },
  probeConcurrency: {
    kind: "number",
    default: 2,
    label: "Probes in flight per domain",
    min: 1,
    max: MAX_PROBE_CONCURRENCY,
    isInteger: true,
  },
  // 0 means no rate cap: only the concurrency limit applies.
  probeRatePerSecond: {
    kind: "number",
    default: 5,
    label: "Requests per second per domain (0 = no cap)",
    min: 0,
    max: MAX_PROBE_RATE_PER_SECOND,
    isInteger: false,
  },
} as const satisfies Record<string, SettingDefinition>;

export type SettingKey = keyof typeof SETTINGS;

type ValueOf<Definition> = Definition extends BooleanSetting
  ? boolean
  : Definition extends NumberSetting
    ? number
    : readonly string[];

export type Settings = { [Key in SettingKey]: ValueOf<(typeof SETTINGS)[Key]> };

export type SettingValue = Settings[SettingKey];

export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];

export type BooleanSettingKey = {
  [Key in SettingKey]: (typeof SETTINGS)[Key]["kind"] extends "boolean" ? Key : never;
}[SettingKey];

export const BOOLEAN_SETTING_KEYS = SETTING_KEYS.filter(
  (key): key is BooleanSettingKey => SETTINGS[key].kind === "boolean",
);

export function isSettingKey(key: unknown): key is SettingKey {
  return typeof key === "string" && Object.hasOwn(SETTINGS, key);
}

export function defaultSettings(): Settings {
  const defaults: Partial<Record<SettingKey, SettingValue>> = {};
  for (const key of SETTING_KEYS) {
    defaults[key] = SETTINGS[key].default;
  }
  return defaults as Settings;
}

function parseBoolean(definition: BooleanSetting, value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`"${definition.label}" must be true or false, got ${String(value)}`);
  }
  return value;
}

function parseNumber(definition: NumberSetting, value: unknown): number {
  const isInRange =
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= definition.min &&
    value <= definition.max &&
    (!definition.isInteger || Number.isInteger(value));
  if (!isInRange) {
    const kind = definition.isInteger ? "an integer" : "a number";
    throw new RangeError(
      `"${definition.label}" must be ${kind} from ${String(definition.min)} to ` +
        `${String(definition.max)}, got ${String(value)}`,
    );
  }
  return value;
}

/** Trims each entry and drops blanks and repeats. */
function parseList(definition: ListSetting, value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new TypeError(`"${definition.label}" must be a list of strings`);
  }
  const entries = [...new Set(value.map((entry) => entry.trim()).filter(Boolean))];
  return entries.length === 0 && definition.isEmptyDefault ? definition.default : entries;
}

/**
 * Checks a value received for a setting and returns it normalised.
 *
 * @throws TypeError or RangeError naming the setting by its label, for the settings page to show.
 */
export function parseSetting<Key extends SettingKey>(key: Key, value: unknown): Settings[Key] {
  const definition: SettingDefinition = SETTINGS[key];
  switch (definition.kind) {
    case "boolean":
      return parseBoolean(definition, value) as Settings[Key];
    case "number":
      return parseNumber(definition, value) as Settings[Key];
    case "list":
      return parseList(definition, value) as Settings[Key];
  }
}
