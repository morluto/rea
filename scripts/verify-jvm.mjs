import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { createOwnedMcpStdioTransport } from "./lib/owned-mcp-stdio.mjs";
import {
  createVerifierRun,
  completeVerifierRun,
  assertVerifierCleanupComplete,
} from "./lib/verifier-run.mjs";
import {
  onceConfirmed,
  VerifierFixture,
  withVerifierFixture,
} from "./lib/verifier-fixture.mjs";
import { completeEvidenceClient } from "./lib/complete-evidence.mjs";
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import { expandToolAvailability } from "../dist/contracts/toolOutputSchemaPrimitives.js";
import { toolContract } from "../dist/contracts/toolContracts.js";
import { evidenceBundleSchema } from "../dist/domain/evidenceBundle.js";
import { selectIntactClass } from "./verify/jvm/selection.mjs";
import { closeVerifierResources } from "./lib/verifier-cleanup.mjs";
import {
  buildJvmFixture,
  digest,
  jvmScenarios,
} from "./verify/jvm/fixtures.mjs";
import {
  semanticResult,
  verifyOutput,
  verifyExportSummary,
} from "./verify/jvm/outputs.mjs";
import {
  mcpTextValue,
  requireMcpToolError,
} from "./lib/mcp-verifier-results.mjs";

if (process.argv.includes("--help")) {
  process.stdout.write(
    "Usage: npm run verify:jvm\n" +
      "Requires Vineflower (REA_VINEFLOWER_COMMAND or PATH) and a full JDK\n" +
      "(JAVA_HOME or javac/jar on PATH). Builds an authored Java fixture and\n" +
      "checks the public CLI and stdio MCP; never runs the fixture or installs tools.\n",
  );
  process.exit(0);
}
assert.deepEqual(process.argv.slice(2), [], "verify:jvm accepts only --help");

const windows = process.platform === "win32";
const run = createVerifierRun();
const commands = await createVerifierCommands();
const cli = fileURLToPath(new URL("./rea.mjs", import.meta.url));
const environment = {
  ...process.env,
  REA_LOG_LEVEL: "silent",
  REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact",
};
const root = await VerifierFixture.open({
  prefix: "rea-jvm-verify-",
  private: false,
});
const directory = root.path;
const report = await withVerifierFixture(root, async () => {
  const client = completeEvidenceClient(
    new Client({ name: "rea-jvm-verifier", version: "1" }),
  );
  const closeClient = root.releaseAfter(onceConfirmed(() => client.close()));
  let transport;
  const closeTransport = root.releaseAfter(
    onceConfirmed(() => transport?.close()),
  );
  root.releaseAfter(() => commands.close());
  if (!windows) {
    root.releaseAfter(async () => {
      const completed = await completeVerifierRun(run);
      assertVerifierCleanupComplete(completed.process_lineage);
    });
  } else {
    const { requireWindowsNativeAuthority } =
      await import("../dist/windows/WindowsNativeLoader.js");
    const { inspection } = requireWindowsNativeAuthority();
    assert.equal(inspection.atomicJobAssignment, true);
    assert.equal(inspection.killOnOwnerClose, true);
    assert.equal(inspection.protocolStdin, true);
  }
  transport = await createOwnedMcpStdioTransport({
    command: process.execPath,
    arguments: [cli, "mcp"],
    hostEnvironment: environment,
    cwd: process.cwd(),
    expectedCommand: null,
    sweepTokenOwnedProcesses: true,
  });
  const validator = new Ajv({ strict: false });
  addFormats(validator);
  const inspected = await runCli("inspect_jvm_decompiler", [
    "inspect-jvm-decompiler",
  ]);
  assert.ok(
    inspected.normalized_result.client.version,
    "Vineflower did not report its version",
  );
  const originals = await buildJvmFixture(directory, environment, commands);
  await client.connect(transport);
  const call = await createToolCaller(client, validator);
  const fixture = await recoverJava8Input(client, call, originals);
  const mcpInspection = await verifyInspection(call, inspected);
  const retained = [mcpInspection];
  const outputs = [];
  const scenarios = jvmScenarios(fixture);
  const summaries = scenarios
    .filter(({ summary }) => summary)
    .map(({ name }) => name);
  assert.ok(summaries.length > 0);
  const pairs = await exportScenarios(scenarios, call);
  await verifyCaseCollision(client, fixture);
  await verifyConflict(client, fixture);
  await verifyMissingDependency(client, fixture);
  await verifyTruncatedArchive(client, fixture);
  const bundle = (await call("get_evidence_bundle", {})).result;
  for (const pair of pairs)
    await verifyPair(pair, { bundle, inspected, outputs, retained });
  await verifyRetention(call, retained, bundle);
  await closeVerifierResources([closeClient, closeTransport]);
  for (const { report, scenario, output } of outputs)
    await verifyOutput(report, scenario, output);
  for (const input of fixture.inputs)
    assert.equal(
      await digest(input.path),
      input.sha256,
      "JVM analysis modified an input artifact",
    );
  return {
    ok: true,
    provider: "vineflower",
    engine_version: inspected.normalized_result.client.version,
    host_platform: process.platform,
    host_arch: process.arch,
    cleanup_basis: windows ? "windows_job_objects" : "verified_process_lineage",
    javac_version: fixture.javacVersion,
    class_majors: fixture.classVersions,
    workflows: scenarios.map(({ name }) => `${name}:cli+stdio-mcp`),
    source_counts: pairs.map(({ scenario, cliEvidence }) => ({
      scenario: scenario.name,
      count: cliEvidence.normalized_result.sources.length,
    })),
    advertised_schemas_valid: true,
    session_availability_verified: true,
    case_distinct_classes: fixture.caseSensitive
      ? "both_sources_preserved"
      : "collision_refused_without_partial_output",
    source_and_manifest_digests_verified: true,
    durable_outputs_after_session_close_verified: true,
    input_bytes_unchanged: true,
    output_conflict_preserved: true,
    explicit_dependency_effect_verified: true,
    missing_dependency_refused: true,
    truncated_archive_details_verified: true,
    damaged_member_recovery_verified: true,
    retained_and_exported_evidence_verified: true,
    summary_scenarios: summaries,
    compilation_status: "not_attempted",
    runtime_equivalence: "unknown",
  };
});
process.stdout.write(
  `${JSON.stringify({ ...report, owned_cleanup_completed: true })}\n`,
);

async function createToolCaller(client, validator) {
  const catalog = await client.listTools();
  const advertised = new Map();
  for (const name of ["inspect_jvm_decompiler", "decompile_jvm_artifact"]) {
    const tool = catalog.tools.find((candidate) => candidate.name === name);
    assert.ok(
      tool?.outputSchema,
      `${name} omitted its advertised output schema`,
    );
    for (const schema of [tool.inputSchema, tool.outputSchema]) {
      assert.equal(
        validator.validateSchema(schema),
        true,
        JSON.stringify(validator.errors),
      );
      validator.compile(schema);
    }
    advertised.set(name, tool);
  }
  return async (name, input) => {
    const tool = advertised.get(name);
    if (tool !== undefined)
      assert.equal(
        validator.validate(tool.inputSchema, input),
        true,
        JSON.stringify(validator.errors),
      );
    const response = await client.callTool(
      { name, arguments: input },
      { timeout: 180_000 },
    );
    assert.notEqual(response.isError, true, mcpTextValue(response));
    const evidence = toolContract(name).outputSchema.parse(
      response.structuredContent,
    );
    assert.deepEqual(
      JSON.parse(mcpTextValue(response)),
      evidence,
      `${name} text/structured Evidence differs`,
    );
    if (tool !== undefined)
      assert.equal(
        validator.validate(tool.outputSchema, evidence),
        true,
        JSON.stringify(validator.errors),
      );
    return evidence;
  };
}

async function verifyInspection(call, inspected) {
  const mcpInspection = await call("inspect_jvm_decompiler", {});
  assert.deepEqual(
    mcpInspection.normalized_result,
    inspected.normalized_result,
  );
  assert.equal(mcpInspection.confidence, "observed");
  assert.equal(mcpInspection.evidence_id, inspected.evidence_id);
  const availability = expandToolAvailability(
    (await call("binary_session", {})).result.tool_availability,
  );
  for (const name of ["inspect_jvm_decompiler", "decompile_jvm_artifact"])
    assert.equal(
      availability.find((tool) => tool.name === name)?.available,
      true,
      `${name} was unavailable with the installed launcher`,
    );
  return mcpInspection;
}

async function exportScenarios(scenarios, call) {
  const pairs = [];
  for (const scenario of scenarios) {
    const cliOutput = join(directory, `${scenario.name}-cli`);
    const mcpOutput = join(directory, `${scenario.name}-mcp`);
    const arguments_ = ["decompile-jvm-artifact", scenario.path, cliOutput];
    for (const path of scenario.classpath) arguments_.push("--classpath", path);
    if (scenario.class_prefix !== undefined)
      arguments_.push("--class-prefix", scenario.class_prefix);
    const bundlePath = scenario.summary
      ? join(directory, `${scenario.name}-evidence.json`)
      : undefined;
    const cliEvidence = await runCli(
      "decompile_jvm_artifact",
      arguments_,
      bundlePath,
    );
    const mcpResult = await call("decompile_jvm_artifact", {
      ...(scenario.summary ? { detail: "summary" } : {}),
      path: scenario.path,
      output_directory: mcpOutput,
      classpath: scenario.classpath,
      ...(scenario.class_prefix === undefined
        ? {}
        : { class_prefix: scenario.class_prefix }),
    });
    pairs.push({ scenario, cliOutput, mcpOutput, cliEvidence, mcpResult });
  }
  return pairs;
}

async function verifyPair(
  { scenario, cliOutput, mcpOutput, cliEvidence, mcpResult },
  { bundle, inspected, outputs, retained },
) {
  const mcpEvidence = scenario.summary
    ? verifyExportSummary(mcpResult, bundle)
    : mcpResult;
  if (scenario.summary) retained.push(mcpResult);
  for (const [evidence, output] of [
    [cliEvidence, cliOutput],
    [mcpEvidence, mcpOutput],
  ]) {
    await verifyOutput(evidence.normalized_result, scenario, output);
    assert.equal(evidence.provider.id, "vineflower");
    assert.equal(
      evidence.provider.version,
      inspected.normalized_result.client.version,
    );
    assert.equal(evidence.confidence, "derived");
    assert.equal(evidence.subject.identity.kind, "file");
    assert.equal(evidence.subject.local_path, scenario.path);
    assert.equal(
      evidence.subject.identity.sha256,
      evidence.normalized_result.target.sha256,
    );
    outputs.push({ report: evidence.normalized_result, scenario, output });
  }
  assert.deepEqual(
    semanticResult(cliEvidence.normalized_result),
    semanticResult(mcpEvidence.normalized_result),
  );
  retained.push(mcpEvidence);
}

async function verifyCaseCollision(client, fixture) {
  if (!fixture.caseSensitive) {
    const output = join(directory, "case-refusal");
    const cliError = await failedExport({
      path: fixture.casePath,
      output_directory: output,
    });
    assert.ok(
      !(await readdir(directory)).includes("case-refusal"),
      "Failed CLI publication retained partial sources",
    );
    const response = await client.callTool({
      name: "decompile_jvm_artifact",
      arguments: { path: fixture.casePath, output_directory: output },
    });
    const error = requireMcpToolError(response);
    assert.equal(cliError.code, error.code);
    assert.equal(cliError.category, error.category);
    assert.equal(error.category, "execution_failure");
    for (const name of [
      "sources/fixture/CaseProbe.java",
      "sources/fixture/caseprobe.java",
    ])
      assert.ok(
        error.message.includes(name),
        "Collision diagnostic omitted a logical source name",
      );
    assert.ok(
      !(await readdir(directory)).includes("case-refusal"),
      "Failed MCP publication retained partial sources",
    );
  }
}

async function verifyMissingDependency(client, fixture) {
  const missing = join(directory, "absent library.jar");
  const output = join(directory, "missing-dependency");
  const classpath = [fixture.classpath[1], missing];
  const input = {
    path: fixture.probePath,
    classpath,
    output_directory: output,
  };
  for (const error of await refusedExports(client, input)) {
    assert.equal(error.code, "invalid_request");
    assert.deepEqual(error.details.issues[0].path, ["classpath", 1]);
    assert.ok(error.details.issues[0].message.includes(missing));
  }
  assert.ok(!(await readdir(directory)).includes("missing-dependency"));
}

async function recoverJava8Input(client, call, fixture) {
  const name = "failed-archive";
  const input = {
    path: fixture.damagedPath,
    output_directory: join(directory, name),
  };
  for (const error of await refusedExports(client, input)) {
    assert.equal(error.code, "unreadable_output");
    assert.equal(error.category, "execution_failure");
    const output = error.details.captured_output;
    assert.ok(output.exit_code > 0);
    assert.equal(output.truncated, false);
    assert.ok(
      [output.stdout, output.stderr].some((text) =>
        text.includes("fixture/Probe"),
      ),
    );
  }
  assert.ok(!(await readdir(directory)).includes(name));
  return selectIntactClass({ call, runCli, directory, fixture });
}

async function verifyTruncatedArchive(client, { truncatedPath, probePath }) {
  for (const [name, path, classpath] of [
    ["target", truncatedPath, []],
    ["dependency", probePath, [truncatedPath]],
  ]) {
    const output = "short-" + name;
    const input = {
      path,
      classpath,
      output_directory: join(directory, output),
    };
    for (const error of await refusedExports(client, input)) {
      assert.equal(error.code, "unsupported_target");
      assert.equal(error.details.path, truncatedPath);
      assert.equal(error.details.failure_kind, "truncated");
      assert.equal(error.details.format, "zip");
      assert.equal(error.details.field, "header");
      assert.equal(error.details.offset, 0);
      assert.equal(error.details.available_bytes, 4);
      assert.equal(error.details.required_bytes, 30);
    }
    assert.ok(!(await readdir(directory)).includes(output));
  }
}

async function refusedExports(client, input) {
  const response = await client.callTool({
    name: "decompile_jvm_artifact",
    arguments: input,
  });
  const mcpError = requireMcpToolError(response);
  const cliError = await failedExport(input);
  return [mcpError, cliError];
}

async function failedExport({ path, output_directory, classpath = [] }) {
  try {
    await runCli("decompile_jvm_artifact", [
      "decompile-jvm-artifact",
      path,
      output_directory,
      ...classpath.flatMap((item) => ["--classpath", item]),
    ]);
  } catch (cause) {
    if (typeof cause.snapshot?.stdout?.text !== "string") throw cause;
    return JSON.parse(cause.snapshot.stdout.text);
  }
  assert.fail("CLI unexpectedly published a refused JVM export");
}

async function verifyConflict(client, fixture) {
  const conflictInput = {
    path: fixture.classPath,
    output_directory: join(directory, "class-cli"),
    classpath: [],
  };
  const [conflictError, cliConflict] = await refusedExports(
    client,
    conflictInput,
  );
  assert.equal(conflictError.code, "invalid_request");
  assert.deepEqual(conflictError.details.issues[0].path, ["output_directory"]);
  assert.match(conflictError.remediation.action, /decompile_jvm_artifact/u);
  assert.match(cliConflict.remediation.action, /rea decompile-jvm-artifact/u);
  assert.deepEqual(cliConflict, {
    ...conflictError,
    details: {
      ...conflictError.details,
      issues: [
        { ...conflictError.details.issues[0], path: ["outputDirectory"] },
      ],
    },
    remediation: cliConflict.remediation,
  });
}

async function verifyRetention(call, retained, bundle) {
  const bundlePath = join(directory, "evidence.json");
  await call("export_evidence_bundle", { path: bundlePath });
  const exported = evidenceBundleSchema.parse(
    JSON.parse(await readFile(bundlePath, "utf8")),
  );
  for (const { records } of [bundle, exported]) {
    const byId = new Map(records.map((record) => [record.evidence_id, record]));
    for (const evidence of retained)
      assert.deepEqual(byId.get(evidence.evidence_id), evidence);
  }
}

async function runCli(operation, arguments_, bundlePath) {
  const delivery =
    bundlePath === undefined
      ? []
      : ["--detail", "summary", "--evidence_output", bundlePath];
  const { stdout } = await commands.exec(
    process.execPath,
    [cli, ...arguments_, ...delivery, "--json"],
    {
      env: environment,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 180_000,
    },
  );
  const result = JSON.parse(stdout);
  const { outputSchema } = toolContract(operation);
  if (bundlePath === undefined) return outputSchema.parse(result);
  assert.equal(result.evidence_bundle.path, bundlePath);
  const bundle = evidenceBundleSchema.parse(
    JSON.parse(await readFile(bundlePath, "utf8")),
  );
  return verifyExportSummary(outputSchema.parse(result.summary), bundle);
}
