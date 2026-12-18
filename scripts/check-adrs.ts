import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ADR_DIRECTORY = "docs/adr";
const ADR_FILE_NAME = /^(\d{4})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const NON_ADR_FILES = new Set(["README.md"]);
const STATUS_HEADING = "## Status";
const REQUIRED_SECTIONS = [
  STATUS_HEADING,
  "## Context",
  "## Decision",
  "## Alternatives considered",
  "## Consequences",
];
const ADR_NUMBER_LENGTH = 4;
const VALID_STATUS = /^(Proposed|Accepted|Deprecated|Superseded by ADR-\d{4})$/;

function statusOf(lines: string[]): string | undefined {
  const headingIndex = lines.indexOf(STATUS_HEADING);
  return lines
    .slice(headingIndex + 1)
    .find((line) => line.trim().length > 0)
    ?.trim();
}

function problemsIn(fileName: string): string[] {
  const match = ADR_FILE_NAME.exec(fileName);
  if (!match) {
    return ["name must be NNNN-kebab-case-title.md"];
  }
  const lines = readFileSync(join(ADR_DIRECTORY, fileName), "utf8").split(/\r?\n/);
  const problems: string[] = [];
  if (!lines[0]?.startsWith(`# ${String(match[1])}. `)) {
    problems.push(`first line must be "# ${String(match[1])}. <title>"`);
  }
  for (const section of REQUIRED_SECTIONS) {
    if (!lines.includes(section)) {
      problems.push(`missing "${section}"`);
    }
  }
  problems.push(...statusProblems(lines));
  return problems;
}

function statusProblems(lines: string[]): string[] {
  const status = statusOf(lines);
  if (lines.includes(STATUS_HEADING) && !VALID_STATUS.test(status ?? "")) {
    return [
      `status "${String(status)}" is not Proposed, Accepted, Deprecated or Superseded by ADR-NNNN`,
    ];
  }
  return [];
}

const adrFiles = readdirSync(ADR_DIRECTORY).filter((name) => !NON_ADR_FILES.has(name));
const numbersSeen = new Map<string, string>();
let problemCount = 0;

for (const fileName of adrFiles) {
  const problems = problemsIn(fileName);
  const adrNumber = fileName.slice(0, ADR_NUMBER_LENGTH);
  const earlierFile = numbersSeen.get(adrNumber);
  if (earlierFile) {
    problems.push(`number ${adrNumber} is also used by ${earlierFile}`);
  }
  numbersSeen.set(adrNumber, fileName);
  for (const problem of problems) {
    console.error(`${ADR_DIRECTORY}/${fileName}: ${problem}`);
  }
  problemCount += problems.length;
}

if (problemCount > 0) {
  process.exit(1);
}
console.log(`${String(adrFiles.length)} ADRs checked.`);
