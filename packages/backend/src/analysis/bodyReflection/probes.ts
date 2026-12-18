import type { RequestParameter } from "#core/types";
import { randomValue, computeKeywordCounts } from "#utils/text";
import { buildEndpoint, bodyScannable } from "#utils/http";
import { errorParamsStore } from "#stores/errorStore";
import { mutateParamValue } from "#utils/query";
import { KEY_WORDS } from "#core/constants";
import { isScanAborted } from "#net/probeLimiter";

// Lightweight SDK-ish type hints (avoid direct import to skirt type module issues)
interface SDKLike {
  console: { log: (msg: string) => void };
  requests: { send(spec: unknown): Promise<any> };
}

/** The failure of a probe send that was not a scan abort; `cause` holds what was thrown. */
export class ProbeSendError extends Error {
  constructor(cause: unknown) {
    super(`sendProbe threw error: ${String(cause)}`, { cause });
    this.name = "ProbeSendError";
  }
}

export const sendProbe = async (sdk: SDKLike, requestSpec: any, params: RequestParameter[]) => {
  try {
    for (const param of params) {
      mutateParamValue(requestSpec, param, param.value ?? "", sdk);
    }
    sdk.console.log(`[Reflector++] Sending probe request...`);
    return await sdk.requests.send(requestSpec);
  } catch (e) {
    if (isScanAborted(e)) {
      throw e;
    }
    throw new ProbeSendError(e);
  }
};

// A param whose random value got a response unlike the baseline but echoing it, e.g. the
// verbose error page a non-numeric page number gets: that response is the param's baseline.
export interface OwnBaseline {
  param: RequestParameter;
  response: any;
}

const echoes = (response: any, value: string): boolean => {
  const type = response.getHeader("Content-Type");
  if (!bodyScannable(type, response.getHeader("X-Content-Type-Options"))) {
    return false;
  }
  return (response.getBody()?.toText() || "").includes(value);
};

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

function isStableLikeBaseline(probe: any, baseline: Baseline): boolean {
  const ctHeader = probe.response.getHeader("Content-Type");
  const nosniffHeader = probe.response.getHeader("X-Content-Type-Options");
  if (!bodyScannable(ctHeader, nosniffHeader)) {
    return false;
  }
  const codeEqual = (probe.response.getCode?.() ?? 0) === baseline.code;
  if (!codeEqual) {
    return false;
  }
  const body = probe.response.getBody()?.toText() || "";
  return sameKeywordCounts(computeKeywordCounts(body, KEY_WORDS), baseline.signature);
}

interface AmbiguousRun {
  sdk: SDKLike;
  input: any;
  params: RequestParameter[];
  ambIdx: number[];
  baseline: Baseline;
  own: OwnBaseline[];
}

// When the bulk probe is stable, adopts its values and response and returns true.
async function tryBulkStabilise(run: AmbiguousRun): Promise<boolean> {
  const { sdk, params, ambIdx } = run;
  const bulkParams: RequestParameter[] = params.map((p, idx) =>
    ambIdx.includes(idx) ? { ...p, value: randomValue() } : p,
  );
  try {
    sdk.console.log(
      `[Reflector++] Ambiguous params detected (${ambIdx.length}). Sending bulk stabilisation probe...`,
    );
    const bulkProbe = await sendProbe(sdk, run.input.request.toSpec(), bulkParams);
    if (isStableLikeBaseline(bulkProbe, run.baseline)) {
      for (const i of ambIdx) {
        params[i]!.value = bulkParams[i]!.value!;
      }
      sdk.console.log(
        "[Reflector++] Bulk stabilisation successful; adopted randomised values for all ambiguous params.",
      );
      run.input = bulkProbe;
      return true;
    }
    sdk.console.log(
      "[Reflector++] Bulk stabilisation not stable; falling back to per-parameter refinement.",
    );
  } catch (e) {
    if (isScanAborted(e)) {
      throw e;
    }
    sdk.console.log(
      `[Reflector++] Bulk stabilisation probe failed (${e}); falling back to per-parameter refinement.`,
    );
  }
  return false;
}

async function refineEachAmbiguous(run: AmbiguousRun): Promise<void> {
  const { sdk, params, own } = run;
  const errStore = errorParamsStore.get();
  const endpoint = buildEndpoint(run.input.request);

  for (const i of run.ambIdx) {
    const param = params[i]!;
    if (errStore.paramErrored(endpoint, param)) {
      continue;
    }
    const mutated = params.map((p, idx) => (idx === i ? { ...p, value: randomValue() } : p));
    try {
      const probe = await sendProbe(sdk, run.input.request.toSpec(), mutated);
      if (isStableLikeBaseline(probe, run.baseline)) {
        param.value = mutated[i]!.value!;
        run.input = probe;
        sdk.console.log(
          `[Reflector++] Stabilised ambiguous param "${param.key}" with randomised value.`,
        );
      } else if (echoes(probe.response, mutated[i]!.value!)) {
        own.push({ param: { ...param, value: mutated[i]!.value! }, response: probe.response });
        sdk.console.log(`[Reflector++] "${param.key}" echoes a random value in another response`);
      } else {
        errStore.addParam(endpoint, param);
      }
    } catch (e) {
      // An aborted scan says nothing about the param itself; don't blocklist it.
      if (isScanAborted(e)) {
        throw e;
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

export const modifyAmbiguousParameters = async (
  sdk: SDKLike,
  input: any,
  params: RequestParameter[],
): Promise<[any, RequestParameter[], OwnBaseline[]]> => {
  const own: OwnBaseline[] = [];
  const ambIdx: number[] = [];
  params.forEach((p, i) => {
    if ((p.value || "").length <= 2) {
      ambIdx.push(i);
    }
  });
  if (ambIdx.length === 0) {
    return [input, params, own];
  }

  const baselineBody = input.response.getBody()?.toText() || "";
  const baseline: Baseline = {
    code: input.response.getCode?.() ?? input.response.getCode?.() ?? 0,
    signature: computeKeywordCounts(baselineBody, KEY_WORDS),
  };
  const run: AmbiguousRun = { sdk, input, params, ambIdx, baseline, own };
  await stabiliseAmbiguous(run);
  return [run.input, params, own];
};
