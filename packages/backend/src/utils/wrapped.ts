import type { Wrapping } from "#core/types";
import { decodeBase64, decodeUtf8, encodeBase64, encodeUtf8 } from "#utils/base64";

// Values wrapped in base64 or a JWT (docs/reflection-gap-plan.md, Q15). A wrapped value is
// unwrapped to its text, probed there, and wrapped again the same way for each probe.

const MIN_WRAPPED_LEN = 8;
// Padded base64 comes in groups of this many chars.
const BASE64_GROUP = 4;
const STD_B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const URL_B64 = /^[A-Za-z0-9_-]+$/;
const JWT = /^eyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*$/;

function isPrintable(text: string): boolean {
  // eslint-disable-next-line no-control-regex -- the control chars are what it rejects
  return text.length > 0 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/.test(text);
}

function base64Text(value: string): string | undefined {
  const bytes = decodeBase64(value);
  const text = bytes ? decodeUtf8(bytes) : undefined;
  return text !== undefined && isPrintable(text) ? text : undefined;
}

// An alphanumeric value fits either alphabet: padded-length ones are read as standard.
function base64Wrapping(value: string): Wrapping | undefined {
  if (URL_B64.test(value) && (/[-_]/.test(value) || value.length % BASE64_GROUP !== 0)) {
    return "base64url";
  }
  if (STD_B64.test(value) && value.length % BASE64_GROUP === 0) {
    return "base64";
  }
  return undefined;
}

function jwtPayload(value: string): string | undefined {
  const [header = "", payload = ""] = value.split(".");
  const head = base64Text(header);
  if (!head || !/"alg"\s*:/.test(head)) {
    return undefined;
  }
  return base64Text(payload);
}

export function unwrap(value: string): { wrapping: Wrapping; text: string } | undefined {
  if (value.length < MIN_WRAPPED_LEN) {
    return undefined;
  }
  if (JWT.test(value)) {
    const text = jwtPayload(value);
    return text === undefined ? undefined : { wrapping: "jwt", text };
  }
  const wrapping = base64Wrapping(value);
  const text = wrapping ? base64Text(value) : undefined;
  return wrapping && text !== undefined ? { wrapping, text } : undefined;
}

// `original` supplies a JWT's header and signature, which are kept as they were: a server
// that reflects a claim of the changed token did not verify its signature.
export function rewrap(wrapping: Wrapping, original: string, text: string): string {
  const bytes = encodeUtf8(text);
  if (wrapping !== "jwt") {
    return encodeBase64(bytes, wrapping === "base64url");
  }
  const [header, , signature] = original.split(".");
  return `${String(header)}.${encodeBase64(bytes, true)}.${String(signature)}`;
}
