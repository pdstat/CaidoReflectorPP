import type { ReplayFixture } from "./replayHarness.js";

// Synthetic case for the FP class fixed in this iteration: a boolean param whose baseline
// value matches a JSON literal (`{"ok":true}`), while every other value is rejected with a
// 500 that quotes it inside a JSON string (`"` and `\` escaped). The structure chars sent in
// the probes arrive literally, but inside that string, so they are not structure.
const fixture: ReplayFixture = {
  name: "json-structure-error-string",
  request: { query: "flag=true", host: "api.example.com", path: "/status" },
  baseline: {
    code: 200,
    headers: { "Content-Type": "application/json" },
    body: `{"ok":true}`,
  },
  probeCode: () => 500,
  reflection: {
    source: "URL",
    param: "flag",
    bodyTemplate: `{"error":"Invalid boolean value [__REFLECT__]"}`,
    escape: { default: "raw", jsonStringLayers: 1 },
  },
};

export default fixture;
