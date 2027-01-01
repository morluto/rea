import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { fileIdentity } from "../../fixtures/evidenceSubject.js";
import { withCanonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { expect, it, onTestFinished } from "vitest";
import { RecordedCrashService } from "../../../src/application/binaryDiagnostics/RecordedCrashService.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { ok } from "../../../src/domain/result.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  recordedCrashFixture,
  RECORDED_CRASH_TEST_PROVIDER,
} from "../../fixtures/binaryDiagnostics/recordedCrash.js";
import { inspectionTestProvider } from "../../fixtures/binaryDiagnostics/inspectionProvider.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

it("records inline recorded-core evidence with compact schemas and canonical path checks", async () => {
  const value = recordedCrashFixture();
  let providerClosed = false;
  let providerCalls = 0;
  const service = new RecordedCrashService({
    ...inspectionTestProvider(RECORDED_CRASH_TEST_PROVIDER, () => {
      providerCalls++;
      return Promise.resolve(ok(value));
    }),
    close: async () => {
      providerClosed = true;
    },
  });
  const session = createTestBinarySession(() => {
    throw new Error("deep provider must not start");
  });
  const server = createServer(
    { kind: "session", session },
    { recordedCrash: service },
  );
  const client = await linkFixtureClient(server, {
    name: "recorded-crash-contract",
    version: "1",
  });
  onTestFinished(async () => {
    await client.close();
    await server.close();
    expect(providerClosed).toBe(true);
    await session.close();
  });
  const { ajv, inputSchema, advertised } = await advertisedMcpToolSchemas(
    client,
    "inspect_recorded_crash",
  );
  expect(ajv.validate(inputSchema, { path: value.artifact.path })).toBe(true);
  expect(
    ajv.validate(inputSchema, {
      path: value.artifact.path,
      approval: true,
    }),
  ).toBe(false);
  const response = await client.callTool(
    {
      name: "inspect_recorded_crash",
      arguments: { path: value.artifact.path },
    },
    { toolDefinition: withCanonicalOutputSchema(advertised) },
  );
  expect(response.isError).not.toBe(true);
  const parsed = toolContract("inspect_recorded_crash").outputSchema.parse(
    response.structuredContent,
  );
  const evidence = parseEvidence(parsed);
  expect(evidence.confidence).toBe("observed");
  expect(fileIdentity(evidence.subject).sha256).toBe(value.artifact.sha256);
  expect(parsed.normalized_result).toEqual(value);
  expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);
  const relative = await client.callTool({
    name: "inspect_recorded_crash",
    arguments: { path: "relative.elf" },
  });
  expect(parseMcpToolError(relative).error.code).toBe("invalid_request");
  expect(providerCalls).toBe(1);
});
