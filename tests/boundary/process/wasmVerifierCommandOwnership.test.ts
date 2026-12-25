import { spawnSync } from "node:child_process";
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

it("passes the cleanup preload to node --import as a file URL, as Windows requires", async () => {
  const { WASM_TOOLS_CLEANUP_PRELOAD_IMPORT } =
    await import("../../../scripts/lib/verify-wasm-tools-cleanup.mjs");
  expect(new URL(WASM_TOOLS_CLEANUP_PRELOAD_IMPORT).protocol).toBe("file:");
  const loaded = spawnSync(
    process.execPath,
    ["--import", WASM_TOOLS_CLEANUP_PRELOAD_IMPORT, "--eval", ""],
    {
      encoding: "utf8",
      env: { ...process.env, REA_CLEANUP_PROBE_MODE: "normal" },
    },
  );
  expect(loaded.status, loaded.stderr).toBe(0);
  for (const path of WASM_VERIFIERS) {
    const source = await readFile(resolve(path), "utf8");
    for (const [, specifier] of source.matchAll(/"--import",\s*([^\s,\]]+)/gu))
      expect(specifier).toBe("WASM_TOOLS_CLEANUP_PRELOAD_IMPORT");
  }
});
