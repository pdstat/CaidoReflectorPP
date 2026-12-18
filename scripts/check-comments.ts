import { execFileSync } from "node:child_process";

// docs/adr/0012-comment-policy.md: an added comment carries no history and runs to three lines
// at most. Only added lines are checked: older comments are brought in line as their files change.
// Usage: node scripts/check-comments.ts --staged | --base <ref>
const SOURCE_FILES = ["*.ts", "*.vue"];
const MAX_BLOCK_LINES = 3;
const MAX_DIFF_BYTES = 67_108_864;
const STAGED_FLAG = "--staged";
const BASE_FLAG = "--base";
const FILE_HEADER = "+++ ";
const NEW_FILE_PREFIX = "+++ b/";
const HUNK_HEADER = "@@";
const ADDED = "+";
const BLOCK_START = "/*";
const LINE_COMMENT = "//";
const BLOCK_CONTINUATION = "*";
const HUNK_START = /^@@ -\d+(?:,\d+)? \+(\d+)/;
const TRAILING_COMMENT = /\s\/\/\s.*$/;
const BLOCK_END = "*/";

const HISTORY: Array<[RegExp, string]> = [
  [/\b(?:19|20)\d\d-\d\d(?:-\d\d)?\b/, "a date"],
  [/\bused to\b/i, '"used to"'],
  [/\bno longer\b/i, '"no longer"'],
  [/\bpreviously\b/i, '"previously"'],
  [/\buntil (?:now|recently|\d)/i, "what it was until"],
  [/(?:^|\s)#\d{2,}\b/, "a pull request or issue number"],
];
const SCAFFOLDING = /^(?:\/\*\*?|\*\/|\*|\/\/)$/;
const JSDOC_TAG = /^\*\s*@(?:param|returns?|throws|public)\b/;

interface NumberedLine {
  line: number;
  text: string;
}

interface ScanState {
  isInBlock: boolean;
}

function diffArgs(argv: string[]): string[] {
  const [mode, base] = argv;
  if (mode === STAGED_FLAG) {
    return ["diff", "--cached"];
  }
  if (mode === BASE_FLAG && base !== undefined) {
    return ["diff", `${base}...HEAD`];
  }
  throw new Error("Usage: node scripts/check-comments.ts --staged | --base <ref>");
}

interface DiffCursor {
  files: Map<string, NumberedLine[]>;
  current: NumberedLine[] | undefined;
  line: number;
}

/** A deleted file's header is "+++ /dev/null": it has no added lines to collect. */
function startFile(cursor: DiffCursor, header: string): void {
  cursor.current = undefined;
  if (header.startsWith(NEW_FILE_PREFIX)) {
    cursor.current = [];
    cursor.files.set(header.slice(NEW_FILE_PREFIX.length), cursor.current);
  }
}

function readDiffLine(cursor: DiffCursor, raw: string): void {
  if (raw.startsWith(FILE_HEADER)) {
    startFile(cursor, raw);
  } else if (raw.startsWith(HUNK_HEADER)) {
    cursor.line = Number(HUNK_START.exec(raw)?.[1] ?? 0);
  } else if (cursor.current !== undefined && raw.startsWith(ADDED)) {
    cursor.current.push({ line: cursor.line, text: raw.slice(ADDED.length) });
    cursor.line += 1;
  }
}

/** Added lines by file, numbered as in the new version. */
function addedLines(args: string[]): Map<string, NumberedLine[]> {
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- git lives in a different place on each developer machine and CI runner
  const diff = execFileSync("git", [...args, "-U0", "--no-color", "--", ...SOURCE_FILES], {
    encoding: "utf8",
    maxBuffer: MAX_DIFF_BYTES,
  });
  const cursor: DiffCursor = { files: new Map(), current: undefined, line: 0 };
  for (const raw of diff.split("\n")) {
    readDiffLine(cursor, raw);
  }
  return cursor.files;
}

/** A comment that is the whole line; `state` carries an open block comment to the next line. */
function commentOf(text: string, state: ScanState): string | undefined {
  const trimmed = text.trim();
  if (state.isInBlock || trimmed.startsWith(BLOCK_START)) {
    state.isInBlock = !trimmed.includes(BLOCK_END);
    return trimmed;
  }
  if (trimmed.startsWith(LINE_COMMENT) || trimmed.startsWith(BLOCK_CONTINUATION)) {
    return trimmed;
  }
  return undefined;
}

/** A comment after code on the same line: checked for history, but never part of a block. */
function trailingCommentOf(text: string): string | undefined {
  return TRAILING_COMMENT.exec(text)?.[0].trim();
}

/** A comment line with no words of its own: an opener, a closer, a blank or a JSDoc tag. */
function isScaffolding(comment: string): boolean {
  return SCAFFOLDING.test(comment) || JSDOC_TAG.test(comment);
}

function lineProblems(where: string, comment: string | undefined): string[] {
  if (comment === undefined) {
    return [];
  }
  return HISTORY.filter(([pattern]) => pattern.test(comment)).map(
    ([, what]) => `${where}: ${what} in a comment; history goes in the commit message`,
  );
}

function blockProblems(file: string, block: NumberedLine[]): string[] {
  const words = block.filter(({ text }) => !isScaffolding(text));
  const [first] = block;
  if (first === undefined || words.length <= MAX_BLOCK_LINES) {
    return [];
  }
  return [
    `${file}:${String(first.line)}: a ${String(words.length)}-line comment; say it in code, ` +
      `in ${String(MAX_BLOCK_LINES)} lines, or in an ADR`,
  ];
}

function fileProblems(file: string, lines: NumberedLine[]): string[] {
  const problems: string[] = [];
  const state: ScanState = { isInBlock: false };
  let block: NumberedLine[] = [];
  let previous: number | undefined;
  for (const { line, text } of lines) {
    const isContinued = previous !== undefined && line === previous + 1;
    if (!isContinued) {
      state.isInBlock = false;
    }
    const comment = commentOf(text, state);
    if (comment === undefined || !isContinued) {
      problems.push(...blockProblems(file, block));
      block = [];
    }
    previous = line;
    problems.push(...lineProblems(`${file}:${String(line)}`, comment ?? trailingCommentOf(text)));
    if (comment !== undefined) {
      block.push({ line, text: comment });
    }
  }
  problems.push(...blockProblems(file, block));
  return problems;
}

const problems = [...addedLines(diffArgs(process.argv.slice(2)))].flatMap(([file, lines]) =>
  fileProblems(file, lines),
);
if (problems.length > 0) {
  console.error(
    `${problems.join("\n")}\n${String(problems.length)} comment problem(s); ` +
      "see docs/adr/0012-comment-policy.md.",
  );
  process.exit(1);
}
console.log("ok: no history or long comments added");
