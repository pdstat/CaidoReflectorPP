import type { GadgetType, ParamSource, ServerDecoder, SeverityTier } from "#core/types";

import { reflectorDataProblems, reflectorDataSchema } from "./reflectorData";

// One key per member of each union the schema repeats: the compiler checks each table against
// its type, and the tests below check the schema against the table.
const SOURCES = {
  URL: true,
  UrlJson: true,
  Cookie: true,
  Body: true,
  BodyJson: true,
  BodyJsonRaw: false, // reported as Body
  Header: true,
  Path: true,
  ParamName: true,
  RawUrl: true,
  UrlB64: true,
  BodyB64: true,
} as const satisfies Record<ParamSource, boolean>;

const SEVERITIES = {
  critical: true,
  high: true,
  medium: true,
  low: true,
  info: true,
} as const satisfies Record<SeverityTier, true>;

const SERVER_DECODERS = {
  plus: true,
  url3: true,
  entity: true,
  js: true,
  nfkc: true,
  css: true,
  percentU: true,
  upper: true,
  lower: true,
} as const satisfies Record<ServerDecoder, true>;

const GADGET_TYPES = {
  "name-control": true,
  "inert-script-block": true,
  "external-resource-host": true,
  "sink-fed-string": true,
  "template-delimiter": true,
  "library-data-attr": true,
  "template-error": true,
  "charset-control": true,
  "content-type-param": true,
  "header-source": true,
  "content-disposition": true,
  rfd: true,
  "link-header": true,
  "sw-scope": true,
  "isolation-weaken": true,
  "clear-site-data": true,
  "cache-control": true,
  sourcemap: true,
  "timing-allow-origin": true,
  "cors-allow-list": true,
  "unverified-jwt": true,
  "no-charset": true,
  "referrer-policy": true,
  "meta-csp": true,
  "cache-poison-candidate": true,
  "sse-injection": true,
  "jsonp-callback": true,
  "target-control": true,
  "rel-control": true,
  "nonce-reflect": true,
  "sri-control": true,
  "iframe-policy": true,
  "form-control": true,
  "invoker-control": true,
  "accesskey-control": true,
  "csp-report-only": true,
  "connection-allowlist": true,
  "content-encoding": true,
  "nosniff-control": true,
  "speculation-rules": true,
} as const satisfies Record<GadgetType, true>;

interface SchemaProperty {
  enum: string[];
}

function schemaEnum(property: string): string[] {
  const defs = reflectorDataSchema["$defs"] as {
    entry: { properties: Record<string, SchemaProperty> };
  };
  return [...(defs.entry.properties[property]?.enum ?? [])].sort((left, right) =>
    left.localeCompare(right),
  );
}

function reported(table: Record<string, boolean>): string[] {
  return Object.entries(table)
    .filter(([, isReported]) => isReported)
    .map(([name]) => name)
    .sort((left, right) => left.localeCompare(right));
}

const VALID_ENTRY = {
  param: "q",
  source: "URL",
  context: "Script String (')",
  severity: "high",
  confirmed: true,
  chars: ["'", "<"],
  reflections: 2,
  gadget: false,
};

describe("the REFLECTOR_DATA schema", () => {
  test.each([
    ["source", SOURCES],
    ["severity", SEVERITIES],
    ["serverDecodes", SERVER_DECODERS],
    ["gadgetType", GADGET_TYPES],
  ] as const)("lists every %s the backend reports", (property, table) => {
    expect(schemaEnum(property)).toEqual(reported(table));
  });

  test("accepts a confirmed entry, an unconfirmed info entry and a gadget", () => {
    const data = [
      VALID_ENTRY,
      { ...VALID_ENTRY, severity: "info", confirmed: false, chars: [] },
      { ...VALID_ENTRY, severity: "low", gadget: true, gadgetType: "name-control" },
      {
        ...VALID_ENTRY,
        variants: { "<": [{ form: "%3C", via: "url", layer: "server" }] },
        cspBypassFor: ["https://app.test"],
        serverDecodes: "plus",
      },
    ];
    expect(reflectorDataProblems(data)).toEqual([]);
  });

  test.each([
    ["an unconfirmed entry above info", { confirmed: false, chars: [] }],
    ["an unconfirmed entry with chars", { confirmed: false, severity: "info" }],
    ["a confirmed info entry", { severity: "info" }],
    [
      "an unconfirmed gadget",
      { confirmed: false, severity: "info", chars: [], gadget: true, gadgetType: "rfd" },
    ],
    ["a gadget with no type", { gadget: true }],
    ["a gadget type on a non-gadget", { gadgetType: "rfd" }],
    ["an unknown gadget type", { gadget: true, gadgetType: "not-a-gadget" }],
    ["an unknown source", { source: "BodyJsonRaw" }],
    ["no reflections", { reflections: 0 }],
    ["a repeated char", { chars: ["<", "<"] }],
    ["an empty char", { chars: [""] }],
    ["an unknown field", { extra: 1 }],
    [
      "a variant in an unknown layer",
      { variants: { "<": [{ form: "%3C", via: "url", layer: "proxy" }] } },
    ],
  ])("rejects %s", (_name, change) => {
    expect(reflectorDataProblems([{ ...VALID_ENTRY, ...change }])).not.toEqual([]);
  });

  test("rejects a missing field and an empty list", () => {
    const withoutReflections = Object.fromEntries(
      Object.entries(VALID_ENTRY).filter(([key]) => key !== "reflections"),
    );
    expect(reflectorDataProblems([withoutReflections])).not.toEqual([]);
    expect(reflectorDataProblems([])).not.toEqual([]);
  });

  test("rejects a context label that maps to no canonical context", () => {
    expect(reflectorDataProblems([{ ...VALID_ENTRY, context: "Nowhere" }])).toEqual([
      'context "Nowhere" maps to no canonical context',
    ]);
  });
});
