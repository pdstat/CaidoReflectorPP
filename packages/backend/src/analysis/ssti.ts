import type { CaidoRequest, CaidoResponse } from "#core/caido";
import type { AnalyzedReflectedParameter, RequestParameter, SeverityTier } from "#core/types";
import { isScanAborted, type ScanSdk } from "#net/probeLimiter";
import { configStore } from "#stores/configStore";
import { buildEndpoint } from "#utils/http";
import { encodeForSource, mutateParamValue } from "#utils/query";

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

const ERB_OPEN = "<%=";
const RAZOR_OPEN = "@(";

// Priority order: when several products come back, the first syntax names the engine. "${}"
// precedes "[[${}]]", so an engine evaluating "${}" everywhere is not reported as Thymeleaf.
export const TEMPLATE_SYNTAXES: TemplateSyntax[] = [
  { open: "{{", close: "}}", engines: "Jinja2/Twig/Nunjucks" },
  { open: "${", close: "}", engines: "FreeMarker/Mako/EL" },
  { open: ERB_OPEN, close: "%>", engines: "ERB/EJS" },
  { open: "#{", close: "}", engines: "Pug/Slim/Ruby" },
  { open: "[[${", close: "}]]", engines: "Thymeleaf" },
  { open: RAZOR_OPEN, close: ")", engines: "Razor" },
];

export interface SstiProbe {
  value: string;
  // The expected product per probed syntax, by index into TEMPLATE_SYNTAXES.
  products: Map<number, string>;
}

function syntaxAt(index: number): TemplateSyntax {
  const syntax = TEMPLATE_SYNTAXES[index];
  if (!syntax) {
    throw new Error(`No template syntax at index ${String(index)}`);
  }
  return syntax;
}

const FACTOR_MIN = 1000;
const FACTOR_SPAN = 9000;

function factor(rand: () => number): number {
  return FACTOR_MIN + Math.floor(rand() * FACTOR_SPAN);
}

function expression(syntax: TemplateSyntax, left: number, right: number): string {
  const inner = `${String(left)}*${String(right)}`;
  return syntax.open === ERB_OPEN ? `<%= ${inner} %>` : `${syntax.open}${inner}${syntax.close}`;
}

// Random four-digit factors give seven- or eight-digit products, unique per syntax. A letter
// separates the expressions, so a server that strips the delimiters cannot run one product
// into the next expression's digits. Razor goes first: it reads "x@(" as an email address.
export function buildSstiProbe(indices: number[], rand: () => number = Math.random): SstiProbe {
  const products = new Map<number, string>();
  const parts: string[] = [];
  for (const i of indices) {
    let left = factor(rand);
    const right = factor(rand);
    while ([...products.values()].includes(String(left * right))) {
      left += 1;
    }
    products.set(i, String(left * right));
    const syntax = syntaxAt(i);
    const part = expression(syntax, left, right);
    if (syntax.open === RAZOR_OPEN) {
      parts.unshift(part);
    } else {
      parts.push(part);
    }
  }
  return { value: parts.join("z"), products };
}

const CHAR_CODE_0 = 48;
const CHAR_CODE_9 = 57;

function isDigitAt(text: string, i: number): boolean {
  const code = text.charCodeAt(i);
  return code >= CHAR_CODE_0 && code <= CHAR_CODE_9;
}

// True when `num` is in `text` with no digit on either side.
function containsNumber(text: string, num: string): boolean {
  let pos = text.indexOf(num);
  while (pos !== -1) {
    if (!isDigitAt(text, pos - 1) && !isDigitAt(text, pos + num.length)) {
      return true;
    }
    pos = text.indexOf(num, pos + 1);
  }
  return false;
}

// The first syntax (in priority order) whose product is in the probe response and was not
// already in the baseline.
export function evaluatedSyntax(
  probe: SstiProbe,
  text: string,
  baseline: string,
): number | undefined {
  for (const [i, product] of [...probe.products].sort(([x], [y]) => x - y)) {
    if (containsNumber(text, product) && !containsNumber(baseline, product)) {
      return i;
    }
  }
  return undefined;
}

// Messages a template engine emits when it fails to compile or render. Engine-specific
// identifiers only: a generic "syntax error" would match SQL and JSON parser errors too.
// Each pattern can only match where one of its literals occurs, so a body without any of
// them skips the regex: QuickJS tries a regex at every offset of a large page.
const ENGINE_ERRORS: Array<[RegExp, string, string[]]> = [
  [
    /jinja2\.exceptions|TemplateSyntaxError|UndefinedError: '/,
    "Jinja2",
    ["jinja2.exceptions", "TemplateSyntaxError", "UndefinedError: '"],
  ],
  [/Twig[\\_]Error/, "Twig", ["Twig"]],
  [/Template render error/, "Nunjucks", ["Template render error"]],
  [
    /freemarker\.(?:core|template)|FreeMarker template error/,
    "FreeMarker",
    ["freemarker.", "FreeMarker template error"],
  ],
  [/mako\.exceptions|mako\.runtime/, "Mako", ["mako."]],
  [
    /org\.thymeleaf|TemplateProcessingException/,
    "Thymeleaf",
    ["org.thymeleaf", "TemplateProcessingException"],
  ],
  [/org\.apache\.velocity/, "Velocity", ["org.apache.velocity"]],
  [/javax\.el\.|jakarta\.el\.|ELException/, "EL", ["javax.el.", "jakarta.el.", "ELException"]],
  [/ActionView::Template::Error|\(erb\):\d+/, "ERB", ["ActionView::Template::Error", "(erb):"]],
  [/\bejs:\d+/, "EJS", ["ejs:"]],
  [/Parse error on line \d+:[\s\S]{0,200}Expecting /, "Handlebars", ["Parse error on line "]],
  [
    /Smarty(?:Compiler)?Exception|Syntax error in template "/,
    "Smarty",
    ["Smarty", 'Syntax error in template "'],
  ],
  [/Liquid (?:syntax )?error/, "Liquid", ["Liquid "]],
  [/tornado\.template/, "Tornado", ["tornado.template"]],
  [
    /RazorEngine|Microsoft\.AspNetCore\.Razor/,
    "Razor",
    ["RazorEngine", "Microsoft.AspNetCore.Razor"],
  ],
  [/\btemplate: \w+:\d+: /, "Go template", ["template: "]],
];

function engineErrorIn(text: string, pattern: RegExp, literals: string[]): boolean {
  return literals.some((literal) => text.includes(literal)) && pattern.test(text);
}

// The engine named by a template error in the probe response that the baseline lacks.
export function templateErrorEngine(text: string, baseline: string): string | undefined {
  for (const [pattern, engine, literals] of ENGINE_ERRORS) {
    if (engineErrorIn(text, pattern, literals) && !engineErrorIn(baseline, pattern, literals)) {
      return engine;
    }
  }
  return undefined;
}

export const SSTI_LABEL = /^server-side template injection \(.+\)$|^template error \(.+\)$/;

export function sstiLabel(index: number): string {
  const syntax = syntaxAt(index);
  return `Server-Side Template Injection (${syntax.open} ${syntax.close}, ${syntax.engines})`;
}

export function sstiSeverity(label: string): SeverityTier {
  return /^server-side template injection/i.test(label) ? "critical" : "low";
}

// The syntax a finding label names, for the report's follow-up payload.
export function syntaxOfLabel(label: string): TemplateSyntax | undefined {
  return TEMPLATE_SYNTAXES.find((syntax) => label.includes(`(${syntax.open} ${syntax.close},`));
}

interface ProbeOutcome {
  syntax?: number | undefined;
  engine?: string | undefined;
  // The probe turned a non-5xx baseline into a 5xx.
  crashed: boolean;
  evidence: string;
}

interface Baseline {
  text: string;
  code: number;
}

// Body first, then header values: a product or engine error can come back in either.
function responseText(response: CaidoResponse): string {
  const body = response.getBody()?.toText() ?? "";
  const headers = response.getHeaders();
  const values = Object.values(headers)
    .flat()
    .filter((value) => typeof value === "string");
  return `${body}\n${values.join("\n")}`;
}

const EVIDENCE_RADIUS = 40;

function around(text: string, needle: RegExp): string {
  const match = needle.exec(text);
  if (!match) {
    return "";
  }
  const from = Math.max(0, match.index - EVIDENCE_RADIUS);
  return text
    .slice(from, match.index + match[0].length + EVIDENCE_RADIUS)
    .replace(/\s+/g, " ")
    .trim();
}

const HTTP_SERVER_ERROR = 500;
const HTTP_BAD_GATEWAY = 502;
const HTTP_SERVICE_UNAVAILABLE = 503;
const HTTP_GATEWAY_TIMEOUT = 504;

// A gateway or availability status (a rate-limiting proxy's bare 503) says nothing about
// how the server handled the value.
const UNAVAILABLE = new Set([HTTP_BAD_GATEWAY, HTTP_SERVICE_UNAVAILABLE, HTTP_GATEWAY_TIMEOUT]);

function outcomeOf(probe: SstiProbe, sent: Baseline, base: Baseline): ProbeOutcome {
  const { text, code } = sent;
  const syntax = evaluatedSyntax(probe, text, base.text);
  const engine = templateErrorEngine(text, base.text);
  const hasCrashed =
    code >= HTTP_SERVER_ERROR && !UNAVAILABLE.has(code) && base.code < HTTP_SERVER_ERROR;
  const hit =
    syntax !== undefined
      ? new RegExp(`(?<!\\d)${String(probe.products.get(syntax))}(?!\\d)`)
      : ENGINE_ERRORS.find(([pattern, , literals]) => engineErrorIn(text, pattern, literals))?.[0];
  return { syntax, engine, crashed: hasCrashed, evidence: hit ? around(text, hit) : "" };
}

async function sendSstiProbe(
  sdk: ScanSdk,
  request: CaidoRequest,
  param: RequestParameter,
  probe: SstiProbe,
  base: Baseline,
): Promise<ProbeOutcome | undefined> {
  const spec = request.toSpec();
  mutateParamValue(spec, param, encodeForSource(param, probe.value), sdk);
  let text: string;
  let code: number;
  try {
    const res = await sdk.requests.send(spec);
    text = responseText(res.response);
    code = res.response.getCode();
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    sdk.console.log(`[Reflector++] SSTI probe error for ${param.key}: ${String(error)}`);
    return undefined;
  }
  return outcomeOf(probe, { text, code }, base);
}

function finding(
  param: RequestParameter,
  context: string,
  chars: string[],
  evidence: string,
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

const ALL_SYNTAXES = TEMPLATE_SYNTAXES.map((syntax, i) => i);

function delimsOf(indices: number[]): string[] {
  return indices.flatMap((i) => [syntaxAt(i).open, syntaxAt(i).close]);
}

// Polyglot first; on an error, one probe per syntax. A product wins; otherwise an engine
// error message, or a 5xx caused by some syntaxes but not all, is a template-error gadget.
// A 5xx on every syntax is a crash on any special character, not a template.
async function probeParam(
  sdk: ScanSdk,
  request: CaidoRequest,
  param: RequestParameter,
  base: Baseline,
): Promise<AnalyzedReflectedParameter | undefined> {
  const poly = buildSstiProbe(ALL_SYNTAXES);
  const first = await sendSstiProbe(sdk, request, param, poly, base);
  if (!first) {
    return undefined;
  }
  if (first.syntax !== undefined) {
    return finding(param, sstiLabel(first.syntax), delimsOf([first.syntax]), first.evidence);
  }
  if (!first.engine && !first.crashed) {
    return undefined;
  }
  sdk.console.log(`[Reflector++] SSTI polyglot errored for ${param.key}; probing each syntax`);
  return probeEachSyntax(param, first, (probe) => sendSstiProbe(sdk, request, param, probe, base));
}

async function probeEachSyntax(
  param: RequestParameter,
  first: ProbeOutcome,
  send: (probe: SstiProbe) => Promise<ProbeOutcome | undefined>,
): Promise<AnalyzedReflectedParameter | undefined> {
  let engine = first.engine;
  let evidence = first.evidence;
  const failing: number[] = [];
  for (const i of ALL_SYNTAXES) {
    const one = await send(buildSstiProbe([i]));
    if (!one) {
      return undefined;
    }
    if (one.syntax !== undefined) {
      return finding(param, sstiLabel(i), delimsOf([i]), one.evidence);
    }
    if (!one.engine && !one.crashed) {
      continue;
    }
    failing.push(i);
    if (!engine && one.engine) {
      engine = one.engine;
      evidence = one.evidence;
    }
  }
  return templateErrorFinding(param, { engine, evidence }, failing);
}

function templateErrorFinding(
  param: RequestParameter,
  error: { engine: string | undefined; evidence: string },
  failing: number[],
): AnalyzedReflectedParameter | undefined {
  if (error.engine) {
    return finding(param, `Template Error (${error.engine})`, delimsOf(failing), error.evidence);
  }
  if (failing.length > 0 && failing.length < ALL_SYNTAXES.length) {
    const syntaxes = failing.map((i) => `${syntaxAt(i).open} ${syntaxAt(i).close}`);
    return finding(
      param,
      `Template Error (HTTP 5xx on ${syntaxes.join(", ")})`,
      delimsOf(failing),
      "",
    );
  }
  return undefined;
}

// (endpoint, source, param) already probed, so repeat traffic does not re-send the polyglot.
const probed = new Set<string>();

// Probes each reflected param once for template evaluation (Extended probes).
export async function checkSsti(
  request: CaidoRequest,
  response: CaidoResponse,
  sdk: ScanSdk,
  reflected: RequestParameter[],
): Promise<AnalyzedReflectedParameter[]> {
  if (!configStore.get("extendedProbes") || reflected.length === 0) {
    return [];
  }
  const endpoint = buildEndpoint(request);
  const base: Baseline = { text: responseText(response), code: response.getCode() };
  const mine: string[] = [];
  sdk.scan.onAbort.push(() => {
    for (const k of mine) {
      probed.delete(k);
    }
  });
  return probeUnprobed(reflected, { endpoint, mine }, (param) =>
    probeParam(sdk, request, param, base),
  );
}

async function probeUnprobed(
  reflected: RequestParameter[],
  scan: { endpoint: string; mine: string[] },
  probe: (param: RequestParameter) => Promise<AnalyzedReflectedParameter | undefined>,
): Promise<AnalyzedReflectedParameter[]> {
  const out: AnalyzedReflectedParameter[] = [];
  for (const param of reflected) {
    const key = `${scan.endpoint}|${param.source}|${param.key}`;
    if (probed.has(key)) {
      continue;
    }
    probed.add(key);
    scan.mine.push(key);
    const found = await probe(param);
    if (found) {
      out.push(found);
    }
  }
  return out;
}
