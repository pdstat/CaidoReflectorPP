import { execFileSync } from "node:child_process";

const JAVASCRIPT_FILES = ["*.js", "*.mjs", "*.cjs"];
const BUILD_OUTPUT = /(^|\/)dist\//;

// eslint-disable-next-line sonarjs/no-os-command-from-path -- git lives in a different place on each developer machine and CI runner
const trackedJavaScript = execFileSync("git", ["ls-files", "--", ...JAVASCRIPT_FILES], {
  encoding: "utf8",
})
  .split("\n")
  .filter((path) => path.length > 0 && !BUILD_OUTPUT.test(path));

if (trackedJavaScript.length > 0) {
  console.error(
    "JavaScript is committed outside dist/. Configuration and scripts are TypeScript " +
      "(docs/adr/0017-typescript-everywhere.md); convert these files:\n" +
      trackedJavaScript.map((path) => `  ${path}`).join("\n"),
  );
  process.exit(1);
}
console.log("ok: no committed JavaScript outside dist/");
