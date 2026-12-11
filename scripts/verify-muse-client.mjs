import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createOwnedMcpStdioTransport } from "./lib/owned-mcp-stdio.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { createVerifierMcpOwner } from "./lib/verifier-mcp-owner.mjs";
import { withVerifierCleanup } from "./lib/verifier-cleanup.mjs";
import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
  createVerifierRun,
} from "./lib/verifier-run.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";
import { completeEvidenceClient } from "./lib/complete-evidence.mjs";

/** Verify default-path Muse Code registration, client listing and owned MCP discovery. */
const repo = fileURLToPath(new URL("..", import.meta.url));
const command = process.env.REA_VERIFY_MUSE_COMMAND ?? "muse";
const reaEntry = join(repo, "scripts/rea.mjs");
const run = createVerifierRun();
const { path: lab } = await VerifierFixture.keepArtifacts({
  prefix: "rea-muse-client-",
});
const home = join(lab, "home");
await mkdir(home, { recursive: true });
const configPath = join(home, ".config", "muse", "settings.json");
const locationOverrides = ["XDG_CONFIG_HOME"];
const isolatedOverrides = locationOverrides.filter(
  (name) => process.env[name] !== undefined,
);
const environment = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  HOPPER_LAUNCHER_PATH: join(lab, "missing-hopper"),
  GHIDRA_INSTALL_DIR: join(lab, "missing-ghidra"),
  JAVA_HOME: join(lab, "missing-java"),
};
// Exercise the default path without letting inherited selectors escape HOME.
for (const name of locationOverrides) delete environment[name];

const commands = await createVerifierCommands();

/** List user-scope servers through the installed CLI and select REA's row. */
const readListedRegistration = async () => {
  const listed = await commands.exec(command, ["mcp", "list", "--json"], {
    cwd: home,
    env: environment,
    timeout: 120_000,
  });
  const servers = JSON.parse(listed.stdout).servers ?? [];
  return servers.find((server) => server.name === "rea");
};

const report = await withVerifierCleanup(async () => {
  let museVersion;
  try {
    const { stdout } = await commands.exec(command, ["--version"], {
      cwd: home,
      env: environment,
      timeout: 60_000,
    });
    museVersion = stdout.trim();
  } catch (cause) {
    return {
      status: "skipped",
      reason: `Could not verify ${command} --version (${cause.code ?? cause.message}). Set REA_VERIFY_MUSE_COMMAND to an installed Muse Code CLI.`,
      command,
    };
  }

  await commands.exec(
    process.execPath,
    [reaEntry, "setup", "--client", "muse", "--skill=false", "--yes", "--json"],
    { cwd: home, env: environment, timeout: 180_000 },
  );
  const settings = JSON.parse(await readFile(configPath, "utf8"));
  const registration = settings.mcpServers?.rea;
  assert(
    registration,
    "setup must write mcpServers.rea into Muse Code's default settings file",
  );
  assert.equal(
    registration.type,
    "stdio",
    "the registration must select the stdio transport",
  );
  assert(Array.isArray(registration.args), "the registration must carry args");
  assert.equal(
    registration.args.at(-1),
    "mcp",
    "the registration must launch the MCP entry point",
  );

  const listedRegistration = await readListedRegistration();
  assert(listedRegistration, "Muse Code must list the REA server REA wrote");
  assert.equal(
    listedRegistration.enabled,
    true,
    "Muse Code must report the REA server enabled",
  );

  const mcp = createVerifierMcpOwner();
  commands.adopt(mcp, "Muse Code MCP discovery");
  const transport = await createOwnedMcpStdioTransport({
    command: registration.command,
    arguments: registration.args,
    hostEnvironment: { ...environment, ...registration.env },
    cwd: home,
    expectedCommand: null,
    sweepTokenOwnedProcesses: true,
  });
  const client = completeEvidenceClient(
    new Client({ name: "rea-muse-verifier", version: "1" }),
  );
  // The SDK keeps stdin open through delayed initialization and tool discovery.
  const connection = await mcp.open(client, transport);
  assert.equal(
    client.getServerVersion()?.name,
    "rea",
    "initialize must identify rea",
  );
  assert(
    connection.definitions.size > 0,
    "the registered server must expose tools",
  );

  return {
    status: "verified",
    client: "muse",
    client_version: museVersion,
    configuration_path: configPath,
    registration_command: registration.command,
    registration_arguments: registration.args,
    tool_count: connection.definitions.size,
    covered: [
      "rea setup writes the default Muse Code registration without path overrides",
      "Muse Code lists the REA server from that file",
      "the registered command completes owned MCP discovery and cleanup",
    ],
    unverified: [
      "Muse Code's project .mcp.json scope (trust-gated; listing above is user scope)",
      "a model-driven tool call inside Muse Code",
      "XDG_CONFIG_HOME override selection (verifier sandboxes the default home path)",
    ],
    isolated_overrides: isolatedOverrides,
  };
}, [() => commands.close()]);

// Publish lineage only after every command and the MCP owner have finished cleanup.
const verifier = await completeVerifierRun(run);
if (report.status === "verified") {
  assertVerifierCleanupComplete(verifier.process_lineage);
}
console.log(
  JSON.stringify(
    {
      ...report,
      process_run: report.status === "verified" ? verifier : run,
    },
    null,
    2,
  ),
);
if (report.status === "skipped") process.exitCode = 2;
