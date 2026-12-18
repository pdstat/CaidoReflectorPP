import type { GadgetType } from "#core/types";

// Attributes whose value is only a gadget (docs/reflection-gap-plan.md, Q21): it cannot run
// script, but it changes where a link opens, how a form submits, which policy a frame gets,
// and so on. `tags` limits a row to the elements where the attribute has that effect.
const ROWS: Array<{
  attrs: string[];
  tags?: string[];
  gadget: GadgetType;
  assessment: string;
  payload?: string;
}> = [
  {
    attrs: ["target", "formtarget"],
    gadget: "target-control",
    assessment:
      "The value names the window a link or form opens in: a window the attacker " +
      "named receives the navigation",
    payload: "attackerwin",
  },
  {
    attrs: ["rel"],
    tags: ["a", "area", "link", "form"],
    gadget: "rel-control",
    assessment:
      "The value sets the link relation: drop noopener/noreferrer, or turn a link " +
      "into a preload, prefetch or stylesheet",
    payload: "opener",
  },
  {
    attrs: ["nonce"],
    tags: ["script", "style", "link"],
    gadget: "nonce-reflect",
    assessment:
      "The value sets a CSP nonce: a nonce of the attacker's choosing, or the page's " +
      "own reflected, lets injected markup pass the policy",
  },
  {
    attrs: ["integrity", "crossorigin"],
    gadget: "sri-control",
    assessment:
      "The value sets subresource integrity or the CORS mode: an empty or wrong hash " +
      "changes what loads, a CORS mode changes what is sent and readable",
  },
  {
    attrs: ["sandbox", "allow"],
    tags: ["iframe"],
    gadget: "iframe-policy",
    assessment: "The value sets an iframe's sandbox or permissions policy",
    payload: "allow-scripts allow-same-origin allow-top-navigation",
  },
  {
    attrs: ["type"],
    tags: ["button", "input"],
    gadget: "form-control",
    assessment:
      "The value changes the control's type: a plain button becomes a submit, an " +
      "input changes what it collects",
    payload: "submit",
  },
  {
    attrs: ["form", "formmethod", "formenctype"],
    gadget: "form-control",
    assessment:
      "The value changes how a form submits: another form owner, GET (fields in the " +
      "URL and the Referer) or another encoding",
    payload: "get",
  },
  {
    attrs: ["popovertarget", "commandfor", "command"],
    tags: ["button", "input"],
    gadget: "invoker-control",
    assessment:
      "The value points a popover or command button at another element, or changes " +
      "the command it runs",
  },
  {
    attrs: ["accesskey"],
    gadget: "accesskey-control",
    assessment:
      "The value sets the element's keyboard shortcut: a key the user presses " + "activates it",
    payload: "x",
  },
];

export const ATTRIBUTE_CONTROL_LABEL = /^attribute control \(([a-z-]+)\)$/;

function rowFor(attr: string, tag?: string) {
  return ROWS.find(
    (row) => row.attrs.includes(attr) && (!tag || !row.tags || row.tags.includes(tag)),
  );
}

const ATTR_NAME = /[^\s"'=<>/]+/.source;
const ATTR_VALUE = /"[^"]*"|'[^']*'|[^\s"'=<>`]+/.source;
const TAG = new RegExp(
  `<([a-zA-Z][\\w-]*)((?:\\s+${ATTR_NAME}(?:\\s*=\\s*(?:${ATTR_VALUE}))?)*)\\s*/?>`,
  "g",
);
const ATTR = new RegExp(`(?<!\\s)\\s+(${ATTR_NAME})(?:\\s*=\\s*(${ATTR_VALUE}))?`, "g");

const GADGET_ATTRS = new Set(ROWS.flatMap((row) => row.attrs));

// True when some offset in `sorted` (ascending) is in [from, to).
function anyIn(sorted: number[], from: number, end: number): boolean {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((sorted[mid] as number) < from) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low < sorted.length && (sorted[low] as number) < end;
}

function gadgetAttrInTag(
  tag: string,
  attrs: string,
  attrsAt: number,
  starts: number[],
): string | undefined {
  for (const attrMatch of attrs.matchAll(ATTR)) {
    const [whole, attrName, value] = attrMatch;
    if (attrName === undefined || value === undefined) {
      continue;
    }
    const attr = attrName.toLowerCase();
    if (!GADGET_ATTRS.has(attr)) {
      continue;
    }
    const valueEnd = attrsAt + attrMatch.index + whole.length;
    if (!anyIn(starts, valueEnd - value.length, valueEnd)) {
      continue;
    }
    if (rowFor(attr, tag)) {
      return attr;
    }
  }
  return undefined;
}

// The gadget attribute a reflection sits in the value of, if any. Only tags holding a
// reflection have their attributes read: a large page has tens of thousands of tags.
export function attributeControlAt(
  body: string,
  matches: Array<[number, number]>,
): string | undefined {
  if (matches.length === 0) {
    return undefined;
  }
  const starts = matches.map(([start]) => start).sort((left, right) => left - right);
  for (const match of body.matchAll(TAG)) {
    const tagAt = match.index;
    const [whole, name, attrs] = match;
    if (name === undefined || attrs === undefined || !anyIn(starts, tagAt, tagAt + whole.length)) {
      continue;
    }
    const attr = gadgetAttrInTag(name.toLowerCase(), attrs, tagAt + 1 + name.length, starts);
    if (attr) {
      return attr;
    }
  }
  return undefined;
}

export function attributeControlLabel(attr: string): string {
  return `Attribute Control (${attr})`;
}

function rowOfLabel(label: string) {
  const attr = ATTRIBUTE_CONTROL_LABEL.exec(label.toLowerCase())?.[1];
  return attr ? rowFor(attr) : undefined;
}

export function attributeControlGadget(label: string): GadgetType | undefined {
  return rowOfLabel(label)?.gadget;
}

export function attributeControlAssessment(label: string): string | undefined {
  return rowOfLabel(label)?.assessment;
}

export function attributeControlPayload(label: string): string | undefined {
  return rowOfLabel(label)?.payload;
}
