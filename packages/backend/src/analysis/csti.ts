import type { PageLibraries, SeverityTier, TemplateHit } from "#core/types";

// Client-side template injection (docs/reflection-gap-plan.md, Q6, the templating rows of
// Q8, and the Knockout/Bootstrap rows of Q21). The runner sends one probe `p{{a}}b(c<%s`;
// the generator reports where it landed and what arrived (TemplateHit); this module turns
// that into the finding.

const NG_NON_BINDABLE = "ng-non-bindable";
const HX_VALS = "hx-vals";
const DATA_BIND = "data-bind";
// Label prefixes, lowercased, by severity.
const TEMPLATE_INJECTION_LABEL = "client-side template injection";
const DIRECTIVE_LABEL = "framework directive";
const BOOTSTRAP_LABEL = "bootstrap html data attribute";

export interface CstiFinding {
  label: string;
  chars: string[];
}

// Script types whose body a template engine compiles: Angular and Vue read {{ }}, the
// underscore/lodash/EJS family runs <% %> as JavaScript.
const NG_TEMPLATE = "text/ng-template";
const VUE_TEMPLATE = "text/x-template";
const ERB_TEMPLATES = new Set([
  "text/template",
  "text/x-underscore-template",
  "text/x-ejs",
  "text/x-tmpl",
]);

function vueOrAlpine(name: string, scopes: TemplateHit["scopes"], libs: PageLibraries): string {
  if (scopes.includes("petite-vue") || libs.vue) {
    return "Vue";
  }
  if (/^[@:]/.test(name) && scopes.includes("Alpine")) {
    return "Alpine";
  }
  return "";
}

function scopedFramework(name: string, hit: TemplateHit, libs: PageLibraries): string | undefined {
  const scopes = hit.scopes;
  if (/^(?:data-|x-)?ng-/.test(name) && name !== NG_NON_BINDABLE) {
    return scopes.includes("AngularJS") ? "AngularJS" : "";
  }
  if (/^x-/.test(name)) {
    return scopes.includes("Alpine") ? "Alpine" : "";
  }
  if (/^(?:v-|@|:)/.test(name)) {
    return vueOrAlpine(name, scopes, libs);
  }
  return undefined;
}

function libraryFramework(name: string, libs: PageLibraries): string | undefined {
  if (/^hx-on/.test(name) || name === HX_VALS) {
    return libs.htmx ? "htmx" : "";
  }
  if (name === DATA_BIND) {
    return libs.knockout ? "Knockout" : "";
  }
  return undefined;
}

// Directive attributes whose value a framework evaluates as an expression, with what has
// to be on the page for that to happen.
function directiveFramework(
  name: string,
  hit: TemplateHit,
  libs: PageLibraries,
): string | undefined {
  return scopedFramework(name, hit, libs) ?? libraryFramework(name, libs);
}

const BOOTSTRAP_HTML_ATTRS = /^data-(?:bs-)?(?:content|title|template)$/;
const BOOTSTRAP_TARGET = /^data-(?:bs-)?target$/;

function braceChars(hit: TemplateHit): string[] {
  return hit.braces ? ["{{", "}}"] : [];
}

function scriptFinding(hit: TemplateHit, libs: PageLibraries): CstiFinding | undefined {
  if (hit.erb && ERB_TEMPLATES.has(hit.name)) {
    return {
      label: "Client-Side Template Injection (underscore/EJS template)",
      chars: ["<%"],
    };
  }
  if (!hit.braces) {
    return undefined;
  }
  if (hit.name === NG_TEMPLATE && hit.scopes.includes("AngularJS")) {
    return {
      label: "Client-Side Template Injection (AngularJS ng-template)",
      chars: braceChars(hit),
    };
  }
  if (hit.name === VUE_TEMPLATE && libs.vue) {
    return {
      label: "Client-Side Template Injection (Vue x-template)",
      chars: braceChars(hit),
    };
  }
  return {
    label: "Template Delimiters (no framework scope)",
    chars: braceChars(hit),
  };
}

// "{{ }}" in text or an attribute value: AngularJS and petite-vue interpolate both. Bare
// delimiters with no scope are a gadget only in HTML text; in attribute values they are
// too common to report.
function interpolation(hit: TemplateHit): CstiFinding | undefined {
  if (!hit.braces) {
    return undefined;
  }
  const scope = hit.scopes.find(
    (candidate) => candidate === "AngularJS" || candidate === "petite-vue",
  );
  if (scope) {
    return {
      label: `Client-Side Template Injection (${scope})`,
      chars: braceChars(hit),
    };
  }
  if (hit.where !== "text") {
    return undefined;
  }
  return {
    label: "Template Delimiters (no framework scope)",
    chars: braceChars(hit),
  };
}

function attrFinding(hit: TemplateHit, libs: PageLibraries): CstiFinding | undefined {
  const framework = directiveFramework(hit.name, hit, libs);
  if (framework) {
    return hit.paren
      ? {
          label: `Framework Directive (${hit.name}, ${framework})`,
          chars: ["("],
        }
      : undefined;
  }
  if (framework !== undefined) {
    return { label: `Library Data Attribute (${hit.name})`, chars: [] };
  }
  if (BOOTSTRAP_HTML_ATTRS.test(hit.name)) {
    if (hit.lt && hit.dataHtml) {
      return {
        label: `Bootstrap HTML Data Attribute (${hit.name})`,
        chars: ["<"],
      };
    }
    return { label: `Library Data Attribute (${hit.name})`, chars: [] };
  }
  if (BOOTSTRAP_TARGET.test(hit.name)) {
    return { label: `Library Data Attribute (${hit.name})`, chars: [] };
  }
  return interpolation(hit);
}

// The strongest finding among the places the probe landed.
function findingOf(hit: TemplateHit, libs: PageLibraries): CstiFinding | undefined {
  if (hit.where === "script") {
    return scriptFinding(hit, libs);
  }
  if (hit.where === "attr") {
    return attrFinding(hit, libs);
  }
  return interpolation(hit);
}

export function cstiFinding(hits: TemplateHit[], libs: PageLibraries): CstiFinding | undefined {
  let best: CstiFinding | undefined;
  for (const hit of hits) {
    const found = findingOf(hit, libs);
    if (found && (!best || rank(cstiSeverity(found.label)) > rank(cstiSeverity(best.label)))) {
      best = found;
    }
  }
  return best;
}

const RANK: Record<SeverityTier, number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};
function rank(tier: SeverityTier): number {
  return RANK[tier];
}

// Template injection and a live directive run code (critical); Bootstrap's data-html
// attributes inject HTML (high); bare delimiters and library attributes are gadgets (low).
export function cstiSeverity(label: string): SeverityTier {
  const lower = label.trim().toLowerCase();
  if (lower.startsWith(TEMPLATE_INJECTION_LABEL) || lower.startsWith(DIRECTIVE_LABEL)) {
    return "critical";
  }
  if (lower.startsWith(BOOTSTRAP_LABEL)) {
    return "high";
  }
  return "low";
}

export const CSTI_LABEL =
  /^(?:client-side template injection|framework directive|bootstrap html data attribute|library data attribute) \(.+\)$|^template delimiters \(no framework scope\)$/;
