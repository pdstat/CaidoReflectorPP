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
  "access-control-allow-origin": ["*", " ", "/", ":", ".", "-", "_"],
  "access-control-allow-credentials": ["t", "r", "u", "e"], // limited; mainly detect full literal echo
  "content-type": [";", " ", "=", "/", "+", "-"],
  refresh: [";", "=", " ", ":", "/", "?", "#"],
  "content-disposition": [";", " ", "=", '"', "'", "*"],
  link: ["<", ">", ",", ";", "=", '"'],
};

export class ResponseHeaderPayloadGenerator {
  static buildPlan(headerNames: string[], extraChars: string[] = []): HeaderProbePlan {
    const needed = new Set<string>();
    for (const h of headerNames) {
      const cs = HEADER_CHARSETS[h.toLowerCase()];
      if (cs) {
        cs.forEach((c) => needed.add(c));
      }
    }
    extraChars.forEach((c) => needed.add(c));
    // Deterministic order
    const chars = Array.from(needed.values());
    const markers: HeaderProbeMarker[] = chars.map((ch) => {
      const pre = randomValue();
      const suf = randomValue();
      // Raw: the caller encodes the whole probe once, as its source needs (encodeForSource).
      const needle = pre + ch + suf;
      return { ch, pre, suf, needle };
    });
    const injectedValue = markers.map((m) => m.needle).join("");
    return { markers, injectedValue };
  }

  static detect(
    headers: Record<string, string | string[]>,
    markers: HeaderProbeMarker[],
  ): HeaderDetectionResult {
    const allowed = new Set<string>();
    // Normalize header values to array of raw strings
    const norm: Array<string> = [];
    for (const v of Object.values(headers)) {
      if (Array.isArray(v)) {
        v.forEach((x) => typeof x === "string" && norm.push(x));
      } else if (typeof v === "string") {
        norm.push(v);
      }
    }
    const joined = norm.join("\n");
    const lowerJoined = joined.toLowerCase();
    for (const m of markers) {
      if (joined.includes(m.needle)) {
        allowed.add(m.ch);
        continue;
      }
      // Check case-insensitive for alphabetic chars that might have transformed case
      if (/^[a-z]$/i.test(m.ch)) {
        const alt = m.pre + m.ch.toLowerCase() + m.suf;
        if (lowerJoined.includes(alt.toLowerCase())) {
          allowed.add(m.ch.toLowerCase());
        }
      }
    }
    return { allowedChars: Array.from(allowed.values()) };
  }
}
