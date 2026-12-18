import { existsSync } from "node:fs";

/**
 * The repository's contracts/ directory, found by walking up from this file: tests also run
 * from Stryker's sandbox copy of the package (docs/adr/0009), at another depth.
 */
export function contractsDir(): URL {
  let dir = new URL("./", import.meta.url);
  for (;;) {
    const candidate = new URL("contracts/reflector-data.schema.json", dir);
    if (existsSync(candidate)) {
      return new URL("contracts/", dir);
    }
    const parent = new URL("../", dir);
    if (parent.href === dir.href) {
      throw new Error(`No contracts/ directory above ${import.meta.url}`);
    }
    dir = parent;
  }
}
