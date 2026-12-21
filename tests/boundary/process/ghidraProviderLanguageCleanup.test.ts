import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { processTest } from "../../support/process/processFixture.js";

processTest.skipIf(!["linux", "darwin"].includes(process.platform))(
  "the language verifier completes the run and retains the primary and both shutdown failures",
  async ({ processes }) => {
    const root = await createTestTempDirectory("rea-language-cleanup-");
    const source = `import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { VerifierFixture } from "./scripts/lib/verifier-fixture.mjs";
import { verifierFailureReasons } from "./scripts/lib/verifier-cleanup.mjs";

const parent = process.argv[1];
process.env.GHIDRA_INSTALL_DIR = parent;
const open = VerifierFixture.open.bind(VerifierFixture);
VerifierFixture.open = (options) => open({ ...options, parent });
Client.prototype.connect = async () => {};
Client.prototype.callTool = async () => { throw new Error("verification failed"); };
Client.prototype.close = async () => { throw new Error("client close failed"); };
StdioClientTransport.prototype.close = async () => { throw new Error("transport close failed"); };

const run = JSON.stringify(pathToFileURL("scripts/lib/verifier-run.mjs").href);
const observed = "data:text/javascript," + encodeURIComponent(
  'export * from ' + run + '; import { completeVerifierRun as finish } from ' + run +
  '; export async function completeVerifierRun(start) { const result = await finish(start); console.error("run completed"); return result; }'
);
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "./lib/verifier-run.mjs"
      ? { url: observed, shortCircuit: true }
      : next(specifier, context);
  },
});
try {
  await import("./scripts/verify-real-ghidra-provider-language.mjs");
} catch (error) {
  console.log(JSON.stringify(verifierFailureReasons(error)));
  process.exitCode = 1;
}
`;
    const result = await processes.run(process.execPath, [
      "--input-type=module",
      "--eval",
      source,
      root,
    ]);
    expect(result.exitCode, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual([
      "verification failed",
      "client close failed",
      "transport close failed",
    ]);
    expect(result.stderr).toContain("run completed");
    const directories = await readdir(root);
    expect(directories).toHaveLength(1);
    const workspace = join(root, directories[0]!);
    expect(result.stderr).toContain(workspace);
    expect(await readFile(join(workspace, "m6809.bin"), "hex")).toBe(
      "86018d01394c39",
    );
  },
);
