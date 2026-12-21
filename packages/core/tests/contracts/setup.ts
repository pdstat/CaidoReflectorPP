import type * as Reporting from "#analysis/reporting";

import { reflectorDataBlockProblems } from "./reflectorData";

// Every REFLECTOR_DATA block any test builds is checked against the contract
// (docs/adr/0011-contract-tests.md); the test that built a bad one fails.
const violations: string[] = [];

vi.mock("#analysis/reporting", async (importOriginal) => {
  const reporting = await importOriginal<typeof Reporting>();
  return {
    ...reporting,
    buildStructuredDataBlock: (...args: Parameters<typeof reporting.buildStructuredDataBlock>) => {
      const block = reporting.buildStructuredDataBlock(...args);
      for (const problem of reflectorDataBlockProblems(block)) {
        violations.push(`${problem}\n  in ${block}`);
      }
      return block;
    },
  };
});

afterEach(() => {
  const found = violations.splice(0);
  if (found.length > 0) {
    throw new Error(
      `REFLECTOR_DATA breaks contracts/reflector-data.schema.json:\n${found.join("\n")}`,
    );
  }
});
