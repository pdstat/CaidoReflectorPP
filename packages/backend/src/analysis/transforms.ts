import type { RequestParameter } from "#core/types";

// Transformation bypasses (docs/reflection-gap-plan.md, Q14 and E2). A breakout char that does
// not survive literally is sent again in every form a server or the browser may turn back into
// it: a second or third URL decode, Unicode normalisation, a lenient UTF-8 or %u decoder, HTML
// entities in each spelling, JS and CSS escapes. Each form is given as it goes on the wire, for
// a value URL-decoded once, and as the value the application then sees. Forms come in
// catalogue order: the first that gets through is the one a report shows.

export interface Alternate {
  via: string;
  wire: string;
  // The decoded value; none for a form that only exists as wire bytes (overlong UTF-8, "+").
  value?: string;
  // The form has no terminator (&#x3c, &lt, \74): what follows must not extend it.
  unterminated?: true;
}

// Close tags the HTML parser also reads as the end of a script, for an escaper that matches
// only "</script>" itself: another case, or a space or "/" before the ">". Tried in this order;
// each is reported as a variant of "<" standing for the whole tag.
export const SCRIPT_CLOSE_FORMS = [
  { form: "</SCRIPT>", via: "script-close-uppercase" },
  { form: "</script >", via: "script-close-space" },
  { form: "</script/>", via: "script-close-slash" },
] as const;

export const SCRIPT_CLOSE_VIAS: ReadonlySet<string> = new Set(
  SCRIPT_CLOSE_FORMS.map((form) => form.via),
);

// Forms a strict decoder rejects, failing the whole value: each is sent in a request of its own.
export const PARSER_UNSAFE_FORMS = ["percent-u", "overlong-utf8"] as const;

const NAMED_ENTITY: Record<string, string> = {
  "<": "lt",
  ">": "gt",
  '"': "quot",
  "'": "apos",
  "&": "amp",
  ":": "colon",
  "(": "lpar",
  ")": "rpar",
  "`": "grave",
  $: "dollar",
  "/": "sol",
  ";": "semi",
  "=": "equals",
  "\\": "bsol",
  "\n": "NewLine",
  "\t": "Tab",
  "{": "lcub",
  "}": "rcub",
  ",": "comma",
  "!": "excl",
  "#": "num",
  "%": "percnt",
  "+": "plus",
  "?": "quest",
  "@": "commat",
  "[": "lsqb",
  "]": "rsqb",
  "*": "ast",
  "|": "verbar",
};
// Named references the HTML parser also decodes without the ";".
const LEGACY_NAMED = new Set(["lt", "gt", "quot", "amp"]);

function hex(code: number) {
  return code.toString(16).toUpperCase().padStart(2, "0");
}

function encoded(via: string, value: string): Alternate {
  return {
    via,
    wire: encodeURIComponent(value),
    value,
  };
}
function unterminated(via: string, value: string): Alternate {
  return {
    ...encoded(via, value),
    unterminated: true,
  };
}

// Chars with forms: printable ASCII, the space, tab and line breaks.
function hasForms(char: string): boolean {
  const code = char.length === 1 ? char.charCodeAt(0) : -1;
  return (code >= 0x20 && code <= 0x7e) || code === 0x09 || code === 0x0a || code === 0x0d;
}

// A Unicode compatibility char that NFKC folds to `code`.
function fullwidth(code: number): string | undefined {
  if (code === 0x20) {
    return "\u3000";
  }
  return code >= 0x21 && code <= 0x7e ? String.fromCharCode(code + 0xfee0) : undefined;
}

function urlForms(code: number): Alternate[] {
  const out = [encoded("double-url", `%${hex(code)}`), encoded("triple-url", `%25${hex(code)}`)];
  const wide = fullwidth(code);
  if (wide) {
    out.push(encoded("fullwidth-nfkc", wide));
  }
  return out;
}

function entityForms(char: string, code: number): Alternate[] {
  const out: Alternate[] = [encoded("html-entity", `&#${code};`)];
  const named = NAMED_ENTITY[char];
  if (named) {
    out.push(encoded("html-entity-named", `&${named};`));
  }
  if (named && LEGACY_NAMED.has(named)) {
    out.push(unterminated("html-entity-named-nosemi", `&${named}`));
  }
  const hexCode = code.toString(16);
  out.push(
    encoded("html-entity-padded", `&#${String(code).padStart(4, "0")};`),
    unterminated("html-entity-nosemi", `&#${code}`),
    encoded("html-entity-hex", `&#x${hexCode};`),
    encoded("html-entity-hex-upper", `&#X${hexCode.toUpperCase()};`),
    encoded("html-entity-hex-padded", `&#x${hexCode.padStart(4, "0")};`),
    unterminated("html-entity-hex-nosemi", `&#x${hexCode}`),
    encoded("html-entity-percent", `&#37;${hex(code)}`),
  );
  return out;
}

function escapeForms(code: number): Alternate[] {
  const hexCode = code.toString(16);
  const oct = code.toString(8);
  const out = [
    encoded("js-hex", `\\x${hexCode.padStart(2, "0")}`),
    encoded("js-unicode", `\\u${hexCode.padStart(4, "0")}`),
    encoded("js-unicode-braced", `\\u{${hexCode}}`),
  ];
  if (oct.length < 3) {
    out.push(unterminated("js-octal", `\\${oct}`));
  }
  out.push(
    encoded("js-octal3", `\\${oct.padStart(3, "0")}`),
    encoded("css-escape", `\\${hexCode} `),
  );
  return out;
}

// The alternates for one printable ASCII char, space, tab or line break; none for anything else.
export function alternatesFor(char: string): Alternate[] {
  if (!hasForms(char)) {
    return [];
  }
  const code = char.charCodeAt(0);
  const out = [...urlForms(code), ...entityForms(char, code), ...escapeForms(code)];
  if (char === " ") {
    out.push({ via: "plus", wire: "+" });
  }
  out.push(
    {
      via: "percent-u",
      wire: `%u${hex(code).padStart(4, "0")}`,
      value: `%u${hex(code).padStart(4, "0")}`,
    },
    { via: "overlong-utf8", wire: `%${hex(0xc0 | (code >> 6))}%${hex(0x80 | (code & 63))}` },
  );
  return out;
}

// How `ch` is written in the form named `via`: the decoded value, else the wire bytes.
export function alternateText(char: string, via: string): string | undefined {
  const alt = alternatesFor(char).find((alternate) => alternate.via === via);
  return alt && (alt.value ?? alt.wire);
}

// Sources injected as the URL-decoded value: the wire form goes straight into the query or
// form pair, or the cookie. Sources carried in JSON get the decoded value, which the JSON
// layer encodes; a path segment gets it too, and the path rewrite percent-encodes it whole.
// Header, base64 and RawUrl values take no forms (gap plan E10).
const WIRE_SOURCES = new Set(["URL", "Body", "ParamName", "Cookie"]);
const VALUE_SOURCES = new Set(["UrlJson", "BodyJson", "BodyJsonRaw", "Path"]);

export function takesAlternates(param: Pick<RequestParameter, "source">): boolean {
  return WIRE_SOURCES.has(param.source) || VALUE_SOURCES.has(param.source);
}

// The text a probe puts in place of the char for `param`, if the form can be carried there.
export function alternateInjection(
  param: Pick<RequestParameter, "source">,
  alt: Alternate,
): string | undefined {
  if (WIRE_SOURCES.has(param.source)) {
    return alt.wire;
  }
  return VALUE_SOURCES.has(param.source) ? alt.value : undefined;
}
