import type { RequestParameter } from "../core/types.js";

// Transformation bypasses (docs/reflection-gap-plan.md, Q14). A breakout char that does not
// survive literally is sent again in forms a server may turn back into it: Unicode
// normalisation, a lenient UTF-8 or %u decoder, a second URL decode, entity or JS-escape
// decoding. Each form is given as it goes on the wire, for a value URL-decoded once.

export interface Alternate {
  via: string;
  wire: string;
}

const NAMED_ENTITY: Record<string, string> = { "<": "lt", ">": "gt", '"': "quot", "'": "apos", "&": "amp" };

const hex = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");

// The alternates for one printable ASCII char; none for anything else.
export function alternatesFor(ch: string): Alternate[] {
  const code = ch.length === 1 ? ch.charCodeAt(0) : 0;
  if (code < 0x21 || code > 0x7e) return [];
  const out: Alternate[] = [
    { via: "fullwidth-nfkc", wire: encodeURIComponent(String.fromCharCode(code + 0xfee0)) },
    { via: "overlong-utf8", wire: `%${hex(0xc0 | (code >> 6))}%${hex(0x80 | (code & 63))}` },
    { via: "percent-u", wire: `%u00${hex(code)}` },
    { via: "double-url", wire: `%25${hex(code)}` },
    { via: "html-entity", wire: encodeURIComponent(`&#${code};`) },
    { via: "js-hex", wire: encodeURIComponent(`\\x${hex(code).toLowerCase()}`) },
    { via: "js-unicode", wire: encodeURIComponent(`\\u00${hex(code).toLowerCase()}`) },
  ];
  const named = NAMED_ENTITY[ch];
  if (named) out.push({ via: "html-entity-named", wire: encodeURIComponent(`&${named};`) });
  return out;
}

// The wire forms assume one URL decode between the request and the application: true of a
// query value, a form value and a query parameter name.
export function takesAlternates(param: Pick<RequestParameter, "source">): boolean {
  return param.source === "URL" || param.source === "Body" || param.source === "ParamName";
}
