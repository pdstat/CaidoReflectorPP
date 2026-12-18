import type { CaidoRequest, CaidoResponse, Exchange } from "#core/caido";
import type { AnalyzedReflectedParameter, RequestParameter } from "#core/types";
import { configStore } from "#stores/configStore";
import { isScanAborted, type Scan, type ScanSdk } from "#net/probeLimiter";
import { buildEndpoint } from "#utils/http";
import { addPair } from "#utils/query";
import { randomValue } from "#utils/text";
import { checkBodyParams } from "#analysis/bodyReflection/bodyReflection";

// Parameter names and the raw query as input sources (docs/reflection-gap-plan.md, Q18).
// Once per endpoint the request is re-sent with an extra `<name>=<value>` pair. Where the
// body echoes the pair whole, the page reflects the raw query (source RawUrl); where it
// echoes the name alone, a parameter name (source ParamName). Either is then probed through
// the normal body pipeline, with the discovery response as the baseline.

// A scan registers its undo on abort; a caller outside a scan passes no scan.
type ProbeSdk = Omit<ScanSdk, "scan"> & { scan?: Scan };

const PARAM_NAME_KEY = "(param name)";
const RAW_QUERY_KEY = "(raw query)";

const discovered = new Set<string>();

export function sourcesIn(
  text: string,
  name: string,
  value: string,
): { paramName: boolean; rawQuery: boolean } {
  const pair = `${name}=${value}`;
  return {
    paramName: text.split(pair).some((part) => part.includes(name)),
    rawQuery: text.includes(pair),
  };
}

function discoveredParams(
  request: CaidoRequest,
  response: CaidoResponse,
  bodyText: string,
  name: string,
  value: string,
): RequestParameter[] {
  const found = sourcesIn(bodyText, name, value);
  const base = {
    method: request.getMethod(),
    code: response.getCode(),
    parentKey: name,
  };
  const params: RequestParameter[] = [];
  if (found.paramName) {
    params.push({ ...base, key: PARAM_NAME_KEY, value: name, source: "ParamName" });
  }
  if (found.rawQuery) {
    params.push({ ...base, key: RAW_QUERY_KEY, value, source: "RawUrl" });
  }
  return params;
}

interface Discovery {
  input: Exchange;
  params: RequestParameter[];
  name: string;
  value: string;
}

// The added pair and where the discovery response echoed it: the finding was found in that
// response, not the one it is reported on.
function evidenceOf(found: Discovery, p: AnalyzedReflectedParameter): string {
  const pair = `${found.name}=${found.value}`;
  const body = found.input.response.getBody()?.toText() ?? "";
  const needle = p.source === "RawUrl" ? pair : found.name;
  const at =
    p.source === "RawUrl"
      ? body.indexOf(pair)
      : body.split(pair).join(" ".repeat(pair.length)).indexOf(needle);
  const around = body.slice(Math.max(0, at - 40), at + needle.length + 40).replace(/\s+/g, " ");
  return `added ${pair}: ...${around}...`;
}

async function discover(request: CaidoRequest, sdk: ProbeSdk): Promise<Discovery | undefined> {
  const name = randomValue();
  const value = randomValue();
  const spec = request.toSpec();
  addPair(spec, name, value);
  try {
    const probe = await sdk.requests.send(spec);
    const params = discoveredParams(
      request,
      probe.response,
      probe.response.getBody()?.toText() ?? "",
      name,
      value,
    );
    return { input: probe, params, name, value };
  } catch (e) {
    if (isScanAborted(e)) {
      throw e;
    }
    sdk.console.log(
      `[Reflector++] Input source discovery failed for ${buildEndpoint(request)}: ${String(e)}`,
    );
    return undefined;
  }
}

export async function checkInputSources(
  request: CaidoRequest,
  sdk: ProbeSdk,
  logUnconfirmed: boolean,
): Promise<AnalyzedReflectedParameter[]> {
  if (!configStore.get("extendedProbes")) {
    return [];
  }
  const endpoint = buildEndpoint(request);
  if (discovered.has(endpoint)) {
    return [];
  }
  discovered.add(endpoint);
  sdk.scan?.onAbort.push(() => discovered.delete(endpoint));
  const found = await discover(request, sdk);
  if (!found || found.params.length === 0) {
    return [];
  }
  sdk.console.log(
    `[Reflector++] ${endpoint} reflects ${found.params.map((p) => p.key).join(", ")}`,
  );
  const results = await checkBodyParams(found.input, sdk, found.params, logUnconfirmed);
  return results.map((p) => ({ ...p, evidence: evidenceOf(found, p) }));
}
