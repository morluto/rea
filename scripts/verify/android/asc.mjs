import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { parseEvidence } from "../../../dist/domain/evidence.js";
import { sha256File } from "../../lib/verifier-file-sha256.mjs";
import { createVerifierCommands } from "../../lib/verify-commands.mjs";
import { createOwnedMcpStdioTransport } from "../../lib/owned-mcp-stdio.mjs";
import { completeEvidenceClient } from "../../lib/complete-evidence.mjs";
import { requireMcpOutput } from "../../lib/mcp-verifier-results.mjs";
import { closeVerifierResources } from "../../lib/verifier-cleanup.mjs";
import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
  createVerifierRun,
} from "../../lib/verifier-run.mjs";
import fixture from "../../fixtures/android/apidemos.json" with { type: "json" };

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const apk = process.env.REA_ANDROID_TEST_APK;
assert(
  apk && process.env.REA_ASC_PYTHON,
  "Select REA_ANDROID_TEST_APK (pinned ApiDemos) and REA_ASC_PYTHON with an existing DroidASC installation",
);
assert.equal(await sha256File(apk), fixture.sha256);
// Prove ASC selection does not acquire Java/JADX as a fallback or prerequisite.
const run = createVerifierRun();
const environment = {
  ...process.env,
  JAVA_HOME: resolve(root, "_reference/absent-java-for-asc-verification"),
};
delete environment.REA_JADX_MCP_JAR;
const commands = await createVerifierCommands();
let client;
let transport;
let failure;
try {
  const cli = (args) =>
    commands.exec(
      process.execPath,
      [resolve(root, "scripts/rea.mjs"), ...args, "--format", "json"],
      {
        cwd: root,
        env: environment,
        timeout: 150_000,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
  const selected = await cli([
    "search-android-classes",
    apk,
    "ApiDemos",
    "--backend",
    "asc",
  ]);
  const evidence = parseEvidence(JSON.parse(selected.stdout));
  assert.equal(evidence.provider.id, "asc");
  assert.equal(evidence.subject.identity.sha256, fixture.sha256);
  assert.equal(evidence.normalized_result.inventory_kind, "dex_definitions");
  assert(evidence.normalized_result.matches.includes(fixture.class_name));
  assert(
    evidence.raw_result.dexes.every((dex) => /^[a-f0-9]{64}$/.test(dex.sha256)),
  );
  console.log(
    "PASS actual ASC CLI Evidence, raw DEX identity and no Java/JADX dependency",
  );

  client = completeEvidenceClient(
    new Client({ name: "rea-real-asc-verifier", version: "1" }),
  );
  transport = await createOwnedMcpStdioTransport({
    command: process.execPath,
    arguments: [resolve(root, "scripts/rea.mjs"), "mcp"],
    hostEnvironment: environment,
    cwd: root,
    expectedCommand: null,
    sweepTokenOwnedProcesses: true,
  });
  commands.adopt(transport, "ASC verifier MCP transport");
  await client.connect(transport, { timeout: 30_000 });
  const discovered = await client.listTools();
  const contract = discovered.tools.find(
    (tool) => tool.name === "search_android_classes",
  );
  assert(contract && JSON.stringify(contract.inputSchema).includes("backend"));
  const response = await client.callTool(
    {
      name: "search_android_classes",
      arguments: { path: apk, query: "ApiDemos", backend: "asc" },
    },
    { timeout: 150_000 },
  );
  assert.notEqual(response.isError, true, JSON.stringify(response));
  const mcp = parseEvidence(
    requireMcpOutput(response, "search_android_classes"),
  );
  assert.deepEqual(mcp.normalized_result, evidence.normalized_result);
  assert.equal(mcp.subject.identity.sha256, fixture.sha256);
  assert.equal(mcp.parameters.backend, "asc");
  console.log(
    "PASS actual ASC MCP discovery, selection, CLI parity and artifact-bound Evidence",
  );
  const absent = await client.callTool(
    {
      name: "search_android_classes",
      arguments: {
        path: apk,
        query: "REA_ASC_ABSENT_CLASS_2fca9",
        backend: "asc",
      },
    },
    { timeout: 150_000 },
  );
  assert.notEqual(absent.isError, true);
  assert.deepEqual(
    parseEvidence(requireMcpOutput(absent, "search_android_classes"))
      .normalized_result.matches,
    [],
  );
  const unsupported = await client.callTool(
    {
      name: "inspect_android_class",
      arguments: { path: apk, class_name: fixture.class_name, backend: "asc" },
    },
    { timeout: 150_000 },
  );
  assert.equal(unsupported.isError, true);
  assert(
    JSON.stringify(unsupported).includes(
      "DroidASC currently supports only search_android_classes",
    ),
  );
  console.log(
    "PASS real no-match and unsupported-operation outcomes without fallback",
  );
} catch (cause) {
  failure = cause;
}
try {
  await closeVerifierResources([
    () => (client === undefined ? undefined : client.close()),
    () => (transport === undefined ? undefined : transport.close()),
    () => commands.close(),
  ]);
} catch (cause) {
  failure =
    failure === undefined
      ? cause
      : new AggregateError(
          [failure, cause],
          "ASC verification and cleanup both failed",
        );
}
if (failure === undefined) {
  try {
    assert.equal(await sha256File(apk), fixture.sha256);
  } catch (cause) {
    failure = cause;
  }
}
try {
  const verifier = await completeVerifierRun(run);
  assertVerifierCleanupComplete(verifier.process_lineage);
} catch (cause) {
  failure =
    failure === undefined
      ? cause
      : new AggregateError(
          [failure, cause],
          "ASC verification and cleanup lineage failed",
        );
}
if (failure !== undefined) throw failure;
console.log(
  "PASS original APK unchanged; static analysis never executes the APK",
);
