import type { RequestParameter } from "../core/types.js";

// Transformation bypasses (docs/reflection-gap-plan.md, Q14). A breakout char that does not
// survive literally is sent again in forms a server may turn back into it: Unicode
// normalisation, a lenient UTF-8 or %u decoder, a second URL decode, entity or JS-escape
// decoding. Each form is given as it goes on the wire, for a value URL-decoded once, and as
// the value the application then sees.

export interface Alternate {
  via: string;
  wire: string;
  // The decoded value; none for a form that only exists as wire bytes (overlong UTF-8).
  value?: string;
}

const NAMED_ENTITY: Record<string, string> = { "<": "lt", ">": "gt", '"': "quot", "'": "apos", "&": "amp" };

const hex = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");

const encoded = (via: string, value: string): Alternate => ({ via, wire: encodeURIComponent(value), value });

// The alternates for one printable ASCII char; none for anything else.
export function alternatesFor(ch: string): Alternate[] {
  const code = ch.length === 1 ? ch.charCodeAt(0) : 0;
  if (code < 0x21 || code > 0x7e) return [];
  const out: Alternate[] = [
    encoded("fullwidth-nfkc", String.fromCharCode(code + 0xfee0)),
    { via: "overlong-utf8", wire: `%${hex(0xc0 | (code >> 6))}%${hex(0x80 | (code & 63))}` },
    { via: "percent-u", wire: `%u00${hex(code)}`, value: `%u00${hex(code)}` },
    encoded("double-url", `%${hex(code)}`),
    encoded("html-entity", `&#${code};`),
    encoded("js-hex", `\\x${hex(code).toLowerCase()}`),
    encoded("js-unicode", `\\u00${hex(code).toLowerCase()}`),
  ];
  const named = NAMED_ENTITY[ch];
  if (named) out.push(encoded("html-entity-named", `&${named};`));
  return out;
}

// How `ch` is written in the form named `via`: the decoded value, else the wire bytes.
export function alternateText(ch: string, via: string): string | undefined {
  const alt = alternatesFor(ch).find((a) => a.via === via);
  return alt && (alt.value ?? alt.wire);
}

// Sources injected as the URL-decoded value: the wire form goes straight into the query or
// form pair. Sources carried in JSON get the decoded value, which the JSON layer encodes.
const WIRE_SOURCES = new Set(["URL", "Body", "ParamName"]);
const VALUE_SOURCES = new Set(["UrlJson", "BodyJson", "BodyJsonRaw"]);

export function takesAlternates(param: Pick<RequestParameter, "source">): boolean {
  return WIRE_SOURCES.has(param.source) || VALUE_SOURCES.has(param.source);
}

// The text a probe puts in place of the char for `param`, if the form can be carried there.
export function alternateInjection(param: Pick<RequestParameter, "source">, alt: Alternate): string | undefined {
  if (WIRE_SOURCES.has(param.source)) return alt.wire;
  return VALUE_SOURCES.has(param.source) ? alt.value : undefined;
}
