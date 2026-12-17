import { readFileSync } from "node:fs";

import Ajv2020 from "ajv/dist/2020";

import { toCanonical } from "#analysis/contextMap";

import { contractsDir } from "./contractsDir";

const SCHEMA_URL = new URL("reflector-data.schema.json", contractsDir());
const BLOCK = /^<!-- REFLECTOR_DATA\n([\s\S]*)\n-->$/;

export const reflectorDataSchema: Record<string, unknown> = JSON.parse(
  readFileSync(SCHEMA_URL, "utf8"),
) as Record<string, unknown>;

const validate = new Ajv2020({ allErrors: true }).compile(reflectorDataSchema);

/** Every way the data fails the contract (docs/adr/0011): the schema, then the context labels. */
export function reflectorDataProblems(data: unknown): string[] {
  if (!validate(data)) {
    return (validate.errors ?? []).map(
      (error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`,
    );
  }
  return (data as Array<{ context: string }>)
    .filter((entry) => toCanonical(entry.context) === undefined)
    .map((entry) => `context "${entry.context}" maps to no canonical context`);
}

/** The problems with one REFLECTOR_DATA block as it appears in a finding's description. */
export function reflectorDataBlockProblems(block: string): string[] {
  const json = BLOCK.exec(block)?.[1];
  if (json === undefined) {
    return ["the block is not wrapped in <!-- REFLECTOR_DATA ... -->"];
  }
  return reflectorDataProblems(JSON.parse(json));
}
