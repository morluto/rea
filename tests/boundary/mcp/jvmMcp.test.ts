import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { RequestAnalysisPort } from "../../../src/ports/AnalysisProvider.js";
import {
  jvmFixtureExecution,
  jvmFixtureTarget as target,
} from "../../fixtures/jvmExecution.js";

import { expandToolAvailability } from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { jvmSourceSummaryViewResultSchema } from "../../../src/domain/analysisView/summarySchemas/jvmSourceSummarySchema.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import type { JvmRequest } from "../../../src/domain/jvm/jvmAnalysis.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { assertAdvertisedMcpContracts } from "./mcpContractHarness.js";

// distinct-adapter: An injected provider exposes successful request forwarding and session retention. The public CLI and stdio cases exercise unavailable tools and conflicting destinations.
it("advertises JVM schemas and preserves caller inputs and source provenance through target-free MCP", async () => {
  const close = vi.fn(async () => {});
  const requests: unknown[] = [];
  const provider: RequestAnalysisPort<JvmRequest> = {
    close,
    async inspectAvailability() {
      return { status: "available", code: null, reason: null, diagnostics: {} };
    },
    async execute(request) {
      requests.push(request);
      return jvmFixtureExecution(request);
    },
  };
  const session = createTestBinarySession(() => {
    throw new Error("No target-bound provider should start");
  });
  const server = createServer(
    { kind: "session", session },
    {
      jvmAnalysis: provider,
      environment: { REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact" },
    },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "jvm-boundary", version: "0.0.0" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  onTestFinished(async () => {
    await client.close();
    await server.close();
    expect(close).toHaveBeenCalled();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const names = ["inspect_jvm_decompiler", "decompile_jvm_artifact"] as const;
  const { tools } = await client.listTools();
  assertAdvertisedMcpContracts(names, tools);
  const status = await client.callTool({
    name: "binary_session",
    arguments: {},
  });
  expect(status.isError).not.toBe(true);
  const statusResult = toolContract("binary_session").outputSchema.parse(
    status.structuredContent,
  );
  for (const name of names)
    expect(
      expandToolAvailability(statusResult.result.tool_availability).find(
        (entry) => entry.name === name,
      ),
    ).toMatchObject({ available: true });
  expect(requests).toHaveLength(0);
  expect(toolContract(names[0]).effects).toMatchObject({
    launchesProcess: true,
    writesFilesystem: false,
  });
  expect(toolContract(names[1]).effects).toMatchObject({
    launchesProcess: true,
    writesFilesystem: true,
    mutatesTarget: false,
    idempotent: false,
  });
  const invalid = await client.callTool({
    name: names[1],
    arguments: { path: target.path },
  });
  expect(invalid.isError).toBe(true);
  expect(requests).toHaveLength(0);
  const input = {
    path: target.path,
    output_directory: "/analysis/probe",
    classpath: ["/targets/dependency.jar"],
    class_prefix: "org/example/",
  };
  for (const class_prefix of [
    "/example",
    "org.example",
    "org\\example",
    "example ",
    "org/\u00a0Name",
    "org/\0Name",
    "org/\ud800",
  ]) {
    const rejected = await client.callTool({
      name: names[1],
      arguments: { ...input, class_prefix },
    });
    expect(rejected.isError).toBe(true);
  }
  expect(requests).toHaveLength(0);
  for (const name of names) {
    const response = await client.callTool({
      name,
      arguments: name === names[0] ? {} : input,
    });
    expect(response.isError).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    expect(evidence.provider).toEqual({
      id: "vineflower",
      name: "Vineflower",
      version: "1.12.0",
    });
    expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);
    if (name === names[1]) {
      expect(evidence.parameters).toEqual(input);
      expect(evidence.subject).toMatchObject({
        local_path: target.path,
        identity: { kind: "file", format: "zip", sha256: target.sha256 },
      });
      expect(evidence.normalized_result).toMatchObject({
        source_inventory_complete: true,
        source_confidence: "inferred",
        compilation_status: "not_attempted",
        runtime_equivalence: "unknown",
        class_prefix: input.class_prefix,
      });
    }
  }
  const compact = await client.callTool({
    name: names[1],
    arguments: { ...input, detail: "summary" },
  });
  expect(compact.isError).not.toBe(true);
  const summary = jvmSourceSummaryViewResultSchema.parse(
    parseEvidence(compact.structuredContent).normalized_result,
  );
  expect(summary).toMatchObject({
    parent_operation: names[1],
    artifact: { path: target.path, sha256: target.sha256 },
    limitations: [
      "Emitted source inventory does not establish input-class coverage.",
    ],
    summary: {
      manifest: {
        path: "/analysis/probe/manifest.json",
        sha256: "c".repeat(64),
      },
      class_prefix: input.class_prefix,
      source_count: 1,
      dependency_count: 1,
      target_bytes: target.bytes,
      diagnostics: {
        stdout_code_units: 4,
        stderr_code_units: 8,
        exit_code: 0,
        truncated: false,
      },
      client: { version: "1.12.0" },
      source_inventory_complete: true,
      source_confidence: "inferred",
      compilation_status: "not_attempted",
      runtime_equivalence: "unknown",
    },
  });
  expect(summary.summary).not.toHaveProperty("sources");
  expect(summary.summary).not.toHaveProperty("dependencies");
  expect(summary.summary.diagnostics).not.toHaveProperty("stderr");
  const parent = session.evidenceById(summary.parent_evidence_id);
  expect(parent).toMatchObject({
    operation: names[1],
    parameters: input,
    normalized_result: {
      dependencies: [{ sha256: "d".repeat(64) }],
      sources: [
        { relative_path: "org/example/Probe.java", sha256: "b".repeat(64) },
      ],
      diagnostics: { stdout: "done", stderr: "check 🧩" },
    },
  });
  const explicit = await client.callTool({
    name: names[1],
    arguments: { ...input, detail: "complete" },
  });
  expect(parseEvidence(explicit.structuredContent).normalized_result).toEqual(
    parent?.normalized_result,
  );
  expect(requests).toEqual([
    { operation: names[0], input: {} },
    { operation: names[1], input },
    { operation: names[1], input },
    { operation: names[1], input },
  ]);
});
