import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { expect, it } from "vitest";

const WASM_VERIFIERS = [
  "scripts/verify-wasm-artifact.mjs",
  "scripts/verify-wasm-interface-comparison.mjs",
  "scripts/lib/verify-wasm-tools-cleanup.mjs",
];

const UNOWNED_LAUNCH =
  /(?<![\w.])(?:execFile|execFileSync|exec|execSync|spawn|spawnSync|fork)\s*\(|\bpromisify\b|StdioClientTransport|node:child_process/u;

it.each(WASM_VERIFIERS)(
  "%s launches only through the verifier command owner",
  async (path) => {
    const source = await readFile(resolve(path), "utf8");
    expect(source).toContain("createVerifierCommands(");
    expect(source).not.toMatch(UNOWNED_LAUNCH);
  },
);
