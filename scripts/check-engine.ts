import { relative, resolve } from "node:path";
import { build, type Message } from "esbuild";
import typescript from "typescript";

// docs/adr/0023: the engine files listed in tsconfig.engine.json import only each other and
// browser-safe npm packages. The compiler checks globals; this checks imports and the bundle.

const BACKEND = "packages/backend";
const ENGINE_TSCONFIG = `${BACKEND}/tsconfig.engine.json`;
const DECLARATION_SUFFIX = ".d.ts";

interface Engine {
  files: string[];
  options: typescript.CompilerOptions;
}

function readEngine(): Engine {
  const read = typescript.readConfigFile(ENGINE_TSCONFIG, (path) => typescript.sys.readFile(path));
  if (read.error) {
    throw new Error(
      `Cannot read ${ENGINE_TSCONFIG}: ${typescript.flattenDiagnosticMessageText(read.error.messageText, "\n")}`,
    );
  }
  const parsed = typescript.parseJsonConfigFileContent(read.config, typescript.sys, BACKEND);
  const files = parsed.fileNames
    .filter((file) => !file.endsWith(DECLARATION_SUFFIX))
    .map((file) => resolve(file));
  return { files, options: parsed.options };
}

function importProblem(engine: Engine, importer: string, specifier: string): string | undefined {
  const resolved = typescript.resolveModuleName(
    specifier,
    importer,
    engine.options,
    typescript.sys,
  ).resolvedModule;
  if (!resolved) {
    return `imports "${specifier}", which is not an engine file or npm package`;
  }
  if (
    resolved.isExternalLibraryImport === true ||
    engine.files.includes(resolve(resolved.resolvedFileName))
  ) {
    return undefined;
  }
  return `imports "${specifier}", which is not listed in ${ENGINE_TSCONFIG}`;
}

function boundaryProblems(engine: Engine): string[] {
  const problems: string[] = [];
  for (const file of engine.files) {
    const text = typescript.sys.readFile(file) ?? "";
    for (const { fileName } of typescript.preProcessFile(text, true, true).importedFiles) {
      const problem = importProblem(engine, file, fileName);
      if (problem !== undefined) {
        problems.push(`${relative(process.cwd(), file)}: ${problem}`);
      }
    }
  }
  return problems;
}

function messagesOf(error: unknown): string[] {
  const errors = (error as { errors?: Message[] }).errors ?? [];
  if (errors.length === 0) {
    return [String(error)];
  }
  return errors.map((message) => `${message.location?.file ?? "?"}: ${message.text}`);
}

async function browserBundleProblems(engine: Engine): Promise<string[]> {
  try {
    await build({
      stdin: {
        contents: engine.files.map((file) => `import ${JSON.stringify(file)};`).join("\n"),
        resolveDir: resolve(BACKEND),
        loader: "ts",
      },
      bundle: true,
      platform: "browser",
      format: "esm",
      write: false,
      logLevel: "silent",
    });
    return [];
  } catch (error) {
    return messagesOf(error).map((message) => `browser bundle: ${message}`);
  }
}

const engine = readEngine();
const problems = [...boundaryProblems(engine), ...(await browserBundleProblems(engine))];
if (problems.length > 0) {
  console.error(
    "The engine must stay host-agnostic (docs/adr/0023-extract-reflector-core.md): " +
      "import only engine files and browser-safe packages.\n" +
      problems.map((problem) => `  ${problem}`).join("\n"),
  );
  process.exit(1);
}
console.log(
  `ok: ${String(engine.files.length)} engine files stay host-agnostic and bundle for browsers`,
);
