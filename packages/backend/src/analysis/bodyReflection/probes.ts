import type { EngineHooks } from "#core/hooks";
import type { HttpResponse, Exchange, ProbeSpec } from "#core/http";
import type { RequestParameter } from "#core/types";
import { randomValue, computeKeywordCounts } from "#utils/text";
import { buildEndpoint, bodyScannable, type ContentTypeOptions } from "#utils/http";
import type { StateSdk } from "#core/state";
import { mutateParamValue } from "#utils/query";
import { KEY_WORDS } from "#core/constants";
import { isScanAborted } from "#net/probeLimiter";

// The members of a scan's SDK that probing uses.
interface SDKLike {
  hooks: EngineHooks;
  requests: { send(spec: ProbeSpec): Promise<Exchange> };
}

// A scan's SDK as ambiguity refinement uses it: probing, and which bodies are scanned.
type RefineSdk = SDKLike & StateSdk & { options: ContentTypeOptions };

/** The failure of a probe send that was not a scan abort; `cause` holds what was thrown. */
export class ProbeSendError extends Error {
  constructor(cause: unknown) {
    super(`sendProbe threw error: ${String(cause)}`, { cause });
    this.name = "ProbeSendError";
  }
}

export async function sendProbe(
  sdk: SDKLike,
  requestSpec: ProbeSpec,
  params: RequestParameter[],
): Promise<Exchange> {
  try {
    for (const param of params) {
      mutateParamValue(requestSpec, param, param.value ?? "", sdk);
    }
    sdk.hooks.log(`[Reflector++] Sending probe request...`);
    return await sdk.requests.send(requestSpec);
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    throw new ProbeSendError(error);
  }
}

// A param whose random value got a response unlike the baseline but echoing it, e.g. the
// verbose error page a non-numeric page number gets: that response is the param's baseline.
export interface OwnBaseline {
  param: RequestParameter;
  response: HttpResponse;
}

function echoes(response: HttpResponse, value: string, options: ContentTypeOptions): boolean {
  const type = response.getHeader("Content-Type");
  if (!bodyScannable(type, response.getHeader("X-Content-Type-Options"), options)) {
    return false;
  }
  return (response.getBody()?.toText() || "").includes(value);
}

interface Baseline {
  code: number;
  signature: number[];
}

function sameKeywordCounts(signature: number[], baseline: number[]): boolean {
  for (let i = 0; i < signature.length; i++) {
    if (signature[i] !== baseline[i]) {
      return false;
    }
  }
  return true;
}

function isStableLikeBaseline(
  probe: Exchange,
  baseline: Baseline,
  options: ContentTypeOptions,
): boolean {
  const ctHeader = probe.response.getHeader("Content-Type");
  const nosniffHeader = probe.response.getHeader("X-Content-Type-Options");
  if (!bodyScannable(ctHeader, nosniffHeader, options)) {
    return false;
  }
  const isCodeEqual = probe.response.getCode() === baseline.code;
  if (!isCodeEqual) {
    return false;
  }
  const body = probe.response.getBody()?.toText() || "";
  return sameKeywordCounts(computeKeywordCounts(body, KEY_WORDS), baseline.signature);
}

interface AmbiguousRun {
  sdk: RefineSdk;
  input: Exchange;
  params: RequestParameter[];
  ambIdx: number[];
  baseline: Baseline;
  own: OwnBaseline[];
}

// When the bulk probe is stable, adopts its values and response and returns true.
async function tryBulkStabilise(run: AmbiguousRun): Promise<boolean> {
  const { sdk, params, ambIdx } = run;
  const randomised = new Map<number, string>();
  for (const idx of ambIdx) {
    randomised.set(idx, randomValue(sdk.hooks));
  }
  const bulkParams: RequestParameter[] = params.map((param, idx) => {
    const value = randomised.get(idx);
    return value === undefined ? param : { ...param, value };
  });
  try {
    sdk.hooks.log(
      `[Reflector++] Ambiguous params detected (${String(ambIdx.length)}). Sending bulk stabilisation probe...`,
    );
    const bulkProbe = await sendProbe(sdk, run.input.request.toSpec(), bulkParams);
    if (isStableLikeBaseline(bulkProbe, run.baseline, sdk.options)) {
      params.forEach((param, idx) => {
        const value = randomised.get(idx);
        if (value !== undefined) {
          param.value = value;
        }
      });
      sdk.hooks.log(
        "[Reflector++] Bulk stabilisation successful; adopted randomised values for all ambiguous params.",
      );
      run.input = bulkProbe;
      return true;
    }
    sdk.hooks.log(
      "[Reflector++] Bulk stabilisation not stable; falling back to per-parameter refinement.",
    );
  } catch (error) {
    if (isScanAborted(error)) {
      throw error;
    }
    sdk.hooks.log(
      `[Reflector++] Bulk stabilisation probe failed (${String(error)}); falling back to per-parameter refinement.`,
    );
  }
  return false;
}

async function refineEachAmbiguous(run: AmbiguousRun): Promise<void> {
  const { sdk, params, own } = run;
  const errStore = sdk.state.erroredParams;
  const endpoint = buildEndpoint(run.input.request);

  for (const [i, param] of params.entries()) {
    if (!run.ambIdx.includes(i) || errStore.paramErrored(endpoint, param)) {
      continue;
    }
    const value = randomValue(sdk.hooks);
    const mutated = params.map((param, idx) => (idx === i ? { ...param, value } : param));
    try {
      const probe = await sendProbe(sdk, run.input.request.toSpec(), mutated);
      if (isStableLikeBaseline(probe, run.baseline, sdk.options)) {
        param.value = value;
        run.input = probe;
        sdk.hooks.log(
          `[Reflector++] Stabilised ambiguous param "${param.key}" with randomised value.`,
        );
      } else if (echoes(probe.response, value, sdk.options)) {
        own.push({ param: { ...param, value }, response: probe.response });
        sdk.hooks.log(`[Reflector++] "${param.key}" echoes a random value in another response`);
      } else {
        errStore.addParam(endpoint, param);
      }
    } catch (error) {
      // An aborted scan says nothing about the param itself; don't blocklist it.
      if (isScanAborted(error)) {
        throw error;
      }
      errStore.addParam(endpoint, param);
    }
  }
}

async function stabiliseAmbiguous(run: AmbiguousRun): Promise<void> {
  if (!(await tryBulkStabilise(run))) {
    await refineEachAmbiguous(run);
  }
}

export async function modifyAmbiguousParameters(
  sdk: RefineSdk,
  input: Exchange,
  params: RequestParameter[],
): Promise<[Exchange, RequestParameter[], OwnBaseline[]]> {
  const own: OwnBaseline[] = [];
  const ambIdx: number[] = [];
  params.forEach((param, i) => {
    if ((param.value || "").length <= 2) {
      ambIdx.push(i);
    }
  });
  if (ambIdx.length === 0) {
    return [input, params, own];
  }

  const baselineBody = input.response.getBody()?.toText() || "";
  const baseline: Baseline = {
    code: input.response.getCode(),
    signature: computeKeywordCounts(baselineBody, KEY_WORDS),
  };
  const run: AmbiguousRun = { sdk, input, params, ambIdx, baseline, own };
  await stabiliseAmbiguous(run);
  return [run.input, params, own];
}
