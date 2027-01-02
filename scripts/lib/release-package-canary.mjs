import { Client } from "@modelcontextprotocol/client";
import { createVerifierMcpOwner } from "./verifier-mcp-owner.mjs";
import { withVerifierCleanup } from "./verifier-cleanup.mjs";
import { createOwnedMcpStdioTransport } from "./owned-mcp-stdio.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { MCP_TARGET_FREE_ENVIRONMENT_OVERRIDES } from "../../dist/config/mcpTargetEnvironment.js";
import { mergeEnvironmentOverrides } from "../../dist/process/snapshotEnvironment.js";
import { verifyCompleteToolCatalog } from "./verify-package-core.mjs";
import { completeEvidenceClient } from "./complete-evidence.mjs";

export async function installCanaryPackage(
  specifier,
  workspace,
  environment,
  commands,
) {
  const prefix = join(workspace, "installed");
  await commands.installWithoutScripts(
    "install",
    [
      "--no-save",
      "--no-package-lock",
      "--no-audit",
      "--no-fund",
      "--prefix",
      prefix,
      specifier,
    ],
    {
      cwd: workspace,
      env: environment,
      timeout: 600000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return join(prefix, "node_modules", "rea-agents");
}

export async function verifyInstalledCanaryPackage(
  packageRoot,
  version,
  workspace,
  { environment, commands },
) {
  const installed = JSON.parse(
    await readFile(join(packageRoot, "package.json"), "utf8"),
  );
  if (installed.name !== "rea-agents" || installed.version !== version)
    throw new Error(
      `Installed package identity is ${installed.name}@${installed.version}, expected rea-agents@${version}`,
    );
  const launcher = join(packageRoot, "scripts", "rea.mjs");
  for (const option of ["--help", "--llms"])
    await commands.exec(process.execPath, [launcher, option], {
      cwd: workspace,
      env: environment,
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
    });
  return verifyCanaryMcp(launcher, workspace, { environment, commands });
}

export async function verifyCanaryMcp(
  launcher,
  workspace,
  { environment, commands },
) {
  const targetFreeEnvironment = Object.fromEntries(
    Object.entries(
      mergeEnvironmentOverrides(
        environment,
        MCP_TARGET_FREE_ENVIRONMENT_OVERRIDES,
        process.platform,
      ),
    ).filter(([, value]) => value !== undefined),
  );
  const transport = await createOwnedMcpStdioTransport({
    command: process.execPath,
    arguments: [launcher, "mcp"],
    cwd: workspace,
    hostEnvironment: targetFreeEnvironment,
    expectedCommand: null,
    sweepTokenOwnedProcesses: true,
  });
  const client = completeEvidenceClient(
    new Client({ name: "release-package-canary", version: "1" }),
  );
  const owner = createVerifierMcpOwner();
  commands.adopt(owner, "installed package MCP transport");
  return withVerifierCleanup(async () => {
    try {
      await owner.open(client, transport);
      const toolNames = await verifyCompleteToolCatalog(client);
      const { TOOL_CONTRACTS } =
        await import("../../dist/contracts/toolContracts.js");
      return {
        mcpTools: toolNames.length,
        canonicalMcpTools: TOOL_CONTRACTS.length,
      };
    } catch (cause) {
      const stderr = transport.diagnostics()?.stderr ?? "";
      throw new Error(`Installed package MCP verification failed: ${stderr}`, {
        cause,
      });
    }
  }, [() => owner.close()]);
}
