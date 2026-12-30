import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { createOwnedMcpStdioTransport } from "./lib/owned-mcp-stdio.mjs";
import { withVerifierCleanup } from "./lib/verifier-cleanup.mjs";
import {
  createVerifierRun,
  completeVerifierRun,
  assertVerifierCleanupComplete,
} from "./lib/verifier-run.mjs";
import { completeEvidenceClient } from "./lib/complete-evidence.mjs";
import { requireMcpOperationResult } from "./lib/mcp-verifier-results.mjs";
import { sha256File } from "./lib/verifier-file-sha256.mjs";

const [, , path, procedure] = process.argv;
const command = process.env.REA_ZWORD_COMMAND;
assert.ok(
  command && isAbsolute(command),
  "Set REA_ZWORD_COMMAND to the absolute path of zword.",
);
assert.ok(
  path && isAbsolute(path) && procedure,
  "Supply an absolute sample path and a procedure name.",
);
const digest = await sha256File(path);
const client = completeEvidenceClient(
  new Client({ name: "rea-zword-check", version: "1" }),
);
const run = createVerifierRun();
const transport = await createOwnedMcpStdioTransport({
  cwd: process.cwd(),
  expectedCommand: null,
  sweepTokenOwnedProcesses: true,
  command: process.execPath,
  arguments: [fileURLToPath(new URL("./rea.mjs", import.meta.url)), "--mcp"],
  hostEnvironment: {
    REA_ZWORD_COMMAND: command,
    REA_ANALYSIS_PROVIDER: "zword",
    REA_LOG_LEVEL: "silent",
  },
});
async function call(name, args = {}) {
  const response = await client.callTool(
    { name, arguments: args },
    { timeout: 150000 },
  );
  const value = requireMcpOperationResult(response, name);
  if (name === "procedure_address" || name === "procedure_pseudo_code") {
    assert.equal(response.structuredContent.provider.id, "zword");
    assert.equal(response.structuredContent.subject.identity.sha256, digest);
  }
  return value;
}
const report = await withVerifierCleanup(async () => {
  await client.connect(transport);
  await call("open_binary", { path });
  return withVerifierCleanup(async () => {
    const address = await call("procedure_address", { procedure });
    assert.match(address, /^0x[0-9a-f]+$/u);
    const text = await call("procedure_pseudo_code", {
      procedure: address,
      detail: "complete",
    });
    assert.equal(typeof text, "string");
    assert.ok(text.trim().length > 0);
    return {
      provider: "zword",
      address,
      sha256: digest,
      characters: text.length,
    };
  }, [() => call("close_binary")]);
}, [
  () => client.close(),
  () => transport.close(),
  async () => {
    const result = await completeVerifierRun(run);
    if (process.platform !== "win32")
      assertVerifierCleanupComplete(result.process_lineage);
  },
]);
console.log(JSON.stringify(report));
