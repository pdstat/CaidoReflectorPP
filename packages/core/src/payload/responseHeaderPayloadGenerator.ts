import type { EngineHooks } from "#core/hooks";
// Context-aware payload generation & detection for response header reflections.
// Mirrors the philosophy of body reflection probing but simplified for headers.
import { randomValue } from "#utils/text";

export interface HeaderProbeMarker {
  ch: string;
  pre: string;
  suf: string;
  needle: string;
}
export interface HeaderProbePlan {
  markers: HeaderProbeMarker[];
  injectedValue: string;
}
export interface HeaderDetectionResult {
  allowedChars: string[];
}

// Character sets per interesting header. Focus on characters that, if reflected literally,
// expand exploit surface (injection, response splitting, policy relaxation, open redirect, etc.).
const HEADER_CHARSETS: Record<string, string[]> = {
  location: [":", "/", "?", "#", "&", "=", "%", " ", "<", '"', "'", "\\"],
  "set-cookie": [";", ",", "=", " ", '"', "'"],
  "content-security-policy": [";", ",", "'", " ", "*", ":", "/", ".", "(", ")"],
  "content-security-policy-report-only": [";", ",", "'", " ", ":", "/"],
  "access-control-allow-origin": ["*", " ", "/", ":", ".", "-", "_"],
  "access-control-allow-credentials": ["t", "r", "u", "e"], // limited; mainly detect full literal echo
  "content-type": [";", " ", "=", "/", "+", "-"],
  refresh: [";", "=", " ", ":", "/", "?", "#"],
  "content-disposition": [";", " ", "=", '"', "'", "*"],
  link: ["<", ">", ",", ";", "=", '"'],
};

const PERCENT = "%";
const NON_HEX_LETTERS = "ghijklmnopqrstuvwxyz";

// A "%" before two hex digits reads as an escape that servers keep, so the probe would pass or
// fail by chance; starting its suffix with a non-hex letter tests a lone "%".
function percentSuffix(hooks: Pick<EngineHooks, "random">): string {
  const first = NON_HEX_LETTERS.charAt(Math.floor(hooks.random() * NON_HEX_LETTERS.length));
  return first + randomValue(hooks).slice(1);
}

// eslint-disable-next-line @typescript-eslint/no-extraneous-class -- tests spy on its methods
export class ResponseHeaderPayloadGenerator {
  static buildPlan(
    hooks: Pick<EngineHooks, "random">,
    headerNames: string[],
    extraChars: string[] = [],
  ): HeaderProbePlan {
    const needed = new Set<string>();
    for (const headerName of headerNames) {
      const charset = HEADER_CHARSETS[headerName.toLowerCase()];
      if (charset) {
        charset.forEach((char) => needed.add(char));
      }
    }
    extraChars.forEach((char) => needed.add(char));
    // Deterministic order
    const chars = Array.from(needed.values());
    const markers: HeaderProbeMarker[] = chars.map((char) => {
      const pre = randomValue(hooks);
      const suf = char === PERCENT ? percentSuffix(hooks) : randomValue(hooks);
      // Raw: the caller encodes the whole probe once, as its source needs (encodeForSource).
      const needle = pre + char + suf;
      return { ch: char, pre, suf, needle };
    });
    const injectedValue = markers.map((marker) => marker.needle).join("");
    return { markers, injectedValue };
  }

  static detect(
    headers: Record<string, string | string[]>,
    markers: HeaderProbeMarker[],
  ): HeaderDetectionResult {
    const allowed = new Set<string>();
    // Normalize header values to array of raw strings
    const norm: Array<string> = [];
    for (const value of Object.values(headers)) {
      if (Array.isArray(value)) {
        value.forEach((x) => typeof x === "string" && norm.push(x));
      } else if (typeof value === "string") {
        norm.push(value);
      }
    }
    const joined = norm.join("\n");
    const lowerJoined = joined.toLowerCase();
    for (const marker of markers) {
      if (joined.includes(marker.needle)) {
        allowed.add(marker.ch);
        continue;
      }
      // Check case-insensitive for alphabetic chars that might have transformed case
      if (/^[a-z]$/i.test(marker.ch)) {
        const alt = marker.pre + marker.ch.toLowerCase() + marker.suf;
        if (lowerJoined.includes(alt.toLowerCase())) {
          allowed.add(marker.ch.toLowerCase());
        }
      }
    }
    return { allowedChars: Array.from(allowed.values()) };
  }
}
