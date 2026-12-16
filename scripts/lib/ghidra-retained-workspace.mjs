import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { completeEvidenceClient } from "./complete-evidence.mjs";
import { requireMcpOperationResult } from "./mcp-verifier-results.mjs";
import { createVerifierMcpOwner } from "./verifier-mcp-owner.mjs";
import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
} from "./verifier-run.mjs";

/**
 * Open an owned MCP connection using the verifier's exact environment.
 * @param {{
 *   commands: Awaited<ReturnType<typeof import("./verify-commands.mjs").createVerifierCommands>>,
 *   entrypoint: string,
 *   env: NodeJS.ProcessEnv,
 *   name: string,
 *   label: string,
 * }} options
 */
export async function openGhidraRetainedWorkspaceMcp({
  commands,
  entrypoint,
  env,
  name,
  label,
}) {
  const owner = createVerifierMcpOwner();
  const client = completeEvidenceClient(new Client({ name, version: "1" }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entrypoint, "mcp"],
    env,
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => {});
  commands.adopt(owner, label);
  await owner.open(client, transport);
  const raw = (name, args = {}) =>
    client.callTool({ name, arguments: args }, { timeout: 240000 });
  return {
    raw,
    call: async (name, args = {}) =>
      requireMcpOperationResult(await raw(name, args), name),
    close: () => owner.close(),
  };
}

/** Close commands, confirm lineage and emit the report. Keep failed workspaces. */
export async function finishGhidraRetainedWorkspace({
  workspace,
  commands,
  run,
  report,
}) {
  try {
    await workspace.closeEarly([() => commands.close()]);
    report.run = await completeVerifierRun(run);
    assertVerifierCleanupComplete(report.run.process_lineage);
    if (report.status === "verified") await workspace.release();
    else if (report.retained_workspace === undefined)
      report.retained_workspace = workspace.path;
  } catch (cause) {
    report.status = "failed";
    report.cleanup_error = String(cause);
    report.retained_workspace = workspace.path;
    process.exitCode = 1;
  }
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}
