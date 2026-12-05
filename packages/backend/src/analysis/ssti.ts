import type {
  AnalyzedReflectedParameter,
  RequestParameter,
  SeverityTier,
} from "../core/types.js";
import { isScanAborted } from "../net/probeLimiter.js";
import { ConfigStore } from "../stores/configStore.js";
import { buildEndpoint } from "../utils/http.js";
import { encodeForSource, mutateParamValue } from "../utils/query.js";

// Server-side template injection (docs/reflection-gap-plan.md, Q7). One polyglot of template
// arithmetic per reflected (endpoint, param); a product in the response means the server
// evaluated the expression. An error splits the polyglot into one probe per syntax, so an
// engine that rejects one syntax can still evaluate another, and an engine error with no
// product becomes a template-error gadget.

export interface TemplateSyntax {
  open: string;
  close: string;
  engines: string;
}

// Priority order: when several products come back, the first syntax names the engine. "${}"
// precedes "[[${}]]", so an engine evaluating "${}" everywhere is not reported as Thymeleaf.
export const TEMPLATE_SYNTAXES: TemplateSyntax[] = [
  { open: "{{", close: "}}", engines: "Jinja2/Twig/Nunjucks" },
  { open: "${", close: "}", engines: "FreeMarker/Mako/EL" },
  { open: "<%=", close: "%>", engines: "ERB/EJS" },
  { open: "#{", close: "}", engines: "Pug/Slim/Ruby" },
  { open: "[[${", close: "}]]", engines: "Thymeleaf" },
  { open: "@(", close: ")", engines: "Razor" },
];

export interface SstiProbe {
  value: string;
  // The expected product per probed syntax, by index into TEMPLATE_SYNTAXES.
  products: Map<number, string>;
}

function factor(rand: () => number): number {
  return 1000 + Math.floor(rand() * 9000);
}

function expression(syntax: TemplateSyntax, a: number, b: number): string {
  const inner = `${a}*${b}`;
  return syntax.open === "<%=" ? `<%= ${inner} %>` : `${syntax.open}${inner}${syntax.close}`;
}

// Random four-digit factors give seven- or eight-digit products, unique per syntax. A letter
// separates the expressions, so a server that strips the delimiters cannot run one product
// into the next expression's digits. Razor goes first: it reads "x@(" as an email address.
export function buildSstiProbe(indices: number[], rand: () => number = Math.random): SstiProbe {
  const products = new Map<number, string>();
  const parts: string[] = [];
  for (const i of indices) {
    let a = factor(rand);
    const b = factor(rand);
    while ([...products.values()].includes(String(a * b))) a += 1;
    products.set(i, String(a * b));
    const part = expression(TEMPLATE_SYNTAXES[i], a, b);
    if (TEMPLATE_SYNTAXES[i].open === "@(") parts.unshift(part);
    else parts.push(part);
  }
  return { value: parts.join("z"), products };
}

function containsNumber(text: string, n: string): boolean {
  return new RegExp(`(?<!\\d)${n}(?!\\d)`).test(text);
}

// The first syntax (in priority order) whose product is in the probe response and was not
// already in the baseline.
export function evaluatedSyntax(
  probe: SstiProbe, text: string, baseline: string,
): number | undefined {
  const indices = [...probe.products.keys()].sort((x, y) => x - y);
  for (const i of indices) {
    const product = probe.products.get(i);
    if (containsNumber(text, product) && !containsNumber(baseline, product)) return i;
  }
  return undefined;
}

// Messages a template engine emits when it fails to compile or render. Engine-specific
// identifiers only: a generic "syntax error" would match SQL and JSON parser errors too.
const ENGINE_ERRORS: Array<[RegExp, string]> = [
  [/jinja2\.exceptions|TemplateSyntaxError|UndefinedError: '/, "Jinja2"],
  [/Twig[\\_]Error/, "Twig"],
  [/Template render error/, "Nunjucks"],
  [/freemarker\.(?:core|template)|FreeMarker template error/, "FreeMarker"],
  [/mako\.exceptions|mako\.runtime/, "Mako"],
  [/org\.thymeleaf|TemplateProcessingException/, "Thymeleaf"],
  [/org\.apache\.velocity/, "Velocity"],
  [/javax\.el\.|jakarta\.el\.|ELException/, "EL"],
  [/ActionView::Template::Error|\(erb\):\d+/, "ERB"],
  [/\bejs:\d+/, "EJS"],
  [/Parse error on line \d+:[\s\S]{0,200}Expecting /, "Handlebars"],
  [/Smarty(?:Compiler)?Exception|Syntax error in template "/, "Smarty"],
  [/Liquid (?:syntax )?error/, "Liquid"],
  [/tornado\.template/, "Tornado"],
  [/RazorEngine|Microsoft\.AspNetCore\.Razor/, "Razor"],
  [/\btemplate: \w+:\d+: /, "Go template"],
];

// The engine named by a template error in the probe response that the baseline lacks.
export function templateErrorEngine(text: string, baseline: string): string | undefined {
  for (const [pattern, engine] of ENGINE_ERRORS) {
    if (pattern.test(text) && !pattern.test(baseline)) return engine;
  }
  return undefined;
}

export const SSTI_LABEL = /^server-side template injection \(.+\)$|^template error \(.+\)$/;

export function sstiLabel(index: number): string {
  const s = TEMPLATE_SYNTAXES[index];
  return `Server-Side Template Injection (${s.open} ${s.close}, ${s.engines})`;
}

export function sstiSeverity(label: string): SeverityTier {
  return /^server-side template injection/i.test(label) ? "critical" : "low";
}

// The syntax a finding label names, for the report's follow-up payload.
export function syntaxOfLabel(label: string): TemplateSyntax | undefined {
  return TEMPLATE_SYNTAXES.find((s) => label.includes(`(${s.open} ${s.close},`));
}

interface ProbeOutcome {
  syntax?: number;
  engine?: string;
  // The probe turned a non-5xx baseline into a 5xx.
  crashed: boolean;
  evidence: string;
}

interface Baseline {
  text: string;
  code: number;
}

// Body first, then header values: a product or engine error can come back in either.
function responseText(response: any): string {
  const body: string = response.getBody?.()?.toText?.() ?? "";
  const headers: Record<string, string | string[]> = response.getHeaders?.() ?? {};
  const values = Object.values(headers).flat().filter((v) => typeof v === "string");
  return `${body}\n${values.join("\n")}`;
}

function around(text: string, needle: RegExp): string {
  const m = needle.exec(text);
  if (!m) return "";
  const lo = Math.max(0, m.index - 40);
  return text.slice(lo, m.index + m[0].length + 40).replace(/\s+/g, " ").trim();
}

async function sendSstiProbe(
  sdk: any, request: any, param: RequestParameter, probe: SstiProbe, base: Baseline,
): Promise<ProbeOutcome | undefined> {
  const spec = request.toSpec();
  mutateParamValue(spec, param, encodeForSource(param, probe.value), sdk);
  let text: string;
  let code: number;
  try {
    const res = await sdk.requests.send(spec);
    text = responseText(res.response);
    code = res.response.getCode?.() ?? 0;
  } catch (e) {
    if (isScanAborted(e)) throw e;
    sdk.console.log(`[Reflector++] SSTI probe error for ${param.key}: ${e}`);
    return undefined;
  }
  const syntax = evaluatedSyntax(probe, text, base.text);
  const engine = templateErrorEngine(text, base.text);
  const crashed = code >= 500 && base.code < 500;
  const hit = syntax !== undefined
    ? new RegExp(`(?<!\\d)${probe.products.get(syntax)}(?!\\d)`)
    : ENGINE_ERRORS.find(([p]) => p.test(text))?.[0];
  return { syntax, engine, crashed, evidence: hit ? around(text, hit) : "" };
}

function finding(
  param: RequestParameter, context: string, chars: string[], evidence: string,
): AnalyzedReflectedParameter {
  return {
    name: param.key,
    matches: [[0, 0]],
    context,
    aggressive: chars,
    source: param.source,
    value: param.value,
    severity: sstiSeverity(context),
    confirmed: true,
    evidence: evidence || undefined,
  };
}

const ALL_SYNTAXES = TEMPLATE_SYNTAXES.map((_, i) => i);

function delimsOf(indices: number[]): string[] {
  return indices.flatMap((i) => [TEMPLATE_SYNTAXES[i].open, TEMPLATE_SYNTAXES[i].close]);
}

// Polyglot first; on an error, one probe per syntax. A product wins; otherwise an engine
// error message, or a 5xx caused by some syntaxes but not all, is a template-error gadget.
// A 5xx on every syntax is a crash on any special character, not a template.
async function probeParam(
  sdk: any, request: any, param: RequestParameter, base: Baseline,
): Promise<AnalyzedReflectedParameter | undefined> {
  const poly = buildSstiProbe(ALL_SYNTAXES);
  const first = await sendSstiProbe(sdk, request, param, poly, base);
  if (!first) return undefined;
  if (first.syntax !== undefined) {
    return finding(param, sstiLabel(first.syntax), delimsOf([first.syntax]), first.evidence);
  }
  if (!first.engine && !first.crashed) return undefined;
  sdk.console.log(`[Reflector++] SSTI polyglot errored for ${param.key}; probing each syntax`);
  let engine = first.engine;
  let evidence = first.evidence;
  const failing: number[] = [];
  for (const i of ALL_SYNTAXES) {
    const one = await sendSstiProbe(sdk, request, param, buildSstiProbe([i]), base);
    if (!one) return undefined;
    if (one.syntax !== undefined) {
      return finding(param, sstiLabel(i), delimsOf([i]), one.evidence);
    }
    if (!one.engine && !one.crashed) continue;
    failing.push(i);
    if (!engine && one.engine) {
      engine = one.engine;
      evidence = one.evidence;
    }
  }
  if (engine) return finding(param, `Template Error (${engine})`, delimsOf(failing), evidence);
  if (failing.length > 0 && failing.length < ALL_SYNTAXES.length) {
    const syntaxes = failing.map((i) => `${TEMPLATE_SYNTAXES[i].open} ${TEMPLATE_SYNTAXES[i].close}`);
    return finding(param, `Template Error (HTTP 5xx on ${syntaxes.join(", ")})`, delimsOf(failing), "");
  }
  return undefined;
}

// (endpoint, source, param) already probed, so repeat traffic does not re-send the polyglot.
const probed = new Set<string>();

// Probes each reflected param once for template evaluation (Extended probes).
export async function checkSsti(
  request: any, response: any, sdk: any, reflected: RequestParameter[],
): Promise<AnalyzedReflectedParameter[]> {
  if (!ConfigStore.getExtendedProbes() || reflected.length === 0) return [];
  const endpoint = buildEndpoint(request);
  const base: Baseline = { text: responseText(response), code: response.getCode?.() ?? 0 };
  const mine: string[] = [];
  sdk.scan?.onAbort.push(() => { for (const k of mine) probed.delete(k); });
  const out: AnalyzedReflectedParameter[] = [];
  for (const param of reflected) {
    const key = `${endpoint}|${param.source}|${param.key}`;
    if (probed.has(key)) continue;
    probed.add(key);
    mine.push(key);
    const found = await probeParam(sdk, request, param, base);
    if (found) out.push(found);
  }
  return out;
}
