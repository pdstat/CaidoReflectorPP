import { CONTEXT, prettyPrintContext } from "#analysis/contextMap";
import { classifySeverity, type SeverityInputs } from "#analysis/scoring";
import { SEVERITY_ORDER } from "#core/types";
import { fc, test } from "@fast-check/vitest";

const CANONICAL = Object.values(CONTEXT);
const PRETTY = CANONICAL.map((label) => prettyPrintContext(label) ?? label);
const QUALIFIERS = ["", " (')", ' (")', " (unquoted)", " (hidden link)", " headers only"];
const CHARS = [
  "<",
  ">",
  '"',
  "'",
  "`",
  "\\",
  "/",
  "=",
  ";",
  "*",
  "$",
  "{",
  " ",
  "\r",
  "\n",
  "</script>",
];
const HEADERS = [
  "location",
  "set-cookie",
  "content-security-policy",
  "link",
  "content-type",
  "refresh",
];

const context = fc.oneof(
  fc.constantFrom(...CANONICAL),
  fc
    .tuple(fc.constantFrom(...PRETTY), fc.constantFrom(...QUALIFIERS))
    .map(([pretty, qualifier]) => pretty + qualifier),
  fc.string({ maxLength: 20 }),
);

const inputs: fc.Arbitrary<SeverityInputs> = fc.record(
  {
    confirmed: fc.boolean(),
    context,
    allowedChars: fc.subarray(CHARS),
    header: fc.boolean(),
    headerNames: fc.subarray(HEADERS),
    redirectPosition: fc.constantFrom("full-url", "scheme", "host", "path", "query", "unknown"),
    corsExposure: fc.constantFrom("credentialed", "credentials-unseen", "private-network"),
    isJsResponse: fc.boolean(),
  },
  { requiredKeys: ["confirmed", "context", "allowedChars"] },
);

test.prop([inputs])("an unconfirmed reflection is info, a confirmed one never is", (inp) => {
  expect(classifySeverity(inp) === "info").toBe(!inp.confirmed);
});

test.prop([inputs, fc.subarray(CHARS)])(
  "allowing more chars never lowers the severity",
  (inp, extra) => {
    const more = { ...inp, allowedChars: [...new Set([...inp.allowedChars, ...extra])] };
    expect(SEVERITY_ORDER[classifySeverity(more)]).toBeLessThanOrEqual(
      SEVERITY_ORDER[classifySeverity(inp)],
    );
  },
);
