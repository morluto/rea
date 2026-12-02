import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, expect, it } from "vitest";

import { androidVbmetaDescriptorCountOverflow } from "../../../src/domain/firmware/androidVbmeta.fixture.js";
import type { AnalysisProvider } from "../../../src/ports/AnalysisProvider.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { connectFixtureClient } from "../../support/mcp/mcpFixture.js";
import { structured } from "../../support/mcp/toolResult.js";

/**
 * `retryable: true` promises that the unchanged request may succeed. Each
 * refusal here is deterministic, so replaying it unchanged shows whether that
 * promise holds: a retryable refusal must not fail the same way again.
 */
const expectReplayContract = async (
  call: () => Promise<CallToolResult>,
): Promise<ReturnType<typeof parseMcpToolError>["error"]> => {
  const first = parseMcpToolError(await call()).error;
  expect(first.retry_class).toBeDefined();
  expect(first.retryable).toBe(first.retry_class === "same_call");
  const replay = await call();
  if (first.retryable && replay.isError === true)
    expect(parseMcpToolError(replay).error.code).not.toBe(first.code);
  if (!first.retryable) {
    expect(replay.isError).toBe(true);
    expect(parseMcpToolError(replay).error).toMatchObject({
      code: first.code,
      retryable: false,
    });
  }
  return first;
};

const resources: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(
    resources.splice(0).map(async (resource) => resource.close()),
  );
});

const noProvider: AnalysisProvider = {
  identity: () => ({ id: "fixture", name: "Fixture", version: "1" }),
  capabilities: () => [],
  createClient: () => {
    throw new Error("No client is needed for residual unknowns.");
  },
};

it("does not mark a stale unknown revision or a duplicate record retryable", async () => {
  const client = await connectFixtureClient(
    createServer({
      kind: "session",
      session: createTestBinarySession(noProvider),
    }),
    { name: "retryable-replay", version: "1" },
    resources,
  );
  const call = (name: string, args: Record<string, unknown>) => () =>
    client.callTool({ name, arguments: args });
  const fields = {
    question: "Does the replayed refusal stay refused?",
    severity: "medium",
    domain: "replay",
    required_authority: "controlled-replay",
    required_confidence: "observed",
    required_environment: null,
    recommended_probes: [],
    relationships: [],
    supporting_evidence_ids: [],
    contradicting_evidence_ids: [],
  };
  const { question: _question, domain: _domain, ...updateFields } = fields;
  const recorded = await client.callTool({
    name: "record_unknown",
    arguments: fields,
  });
  expect(recorded.isError, JSON.stringify(recorded)).not.toBe(true);
  const head = structured(recorded).result as {
    unknown_id: string;
    revision: number;
  };

  const duplicate = await expectReplayContract(
    call("record_unknown", { ...fields, severity: "high" }),
  );
  expect(duplicate).toMatchObject({
    retryable: false,
    details: { reason: "already-exists", existing_unknown_id: head.unknown_id },
  });

  const stale = await expectReplayContract(
    call("update_unknown", {
      ...updateFields,
      unknown_id: head.unknown_id,
      expected_revision: head.revision + 1,
      status: "open",
      resolution: null,
    }),
  );
  expect(stale).toMatchObject({
    code: "revision_conflict",
    retryable: false,
    details: { current_revision: head.revision },
  });
});

it("does not mark a per-call reader limit retryable", async () => {
  const root = await createTestTempDirectory("rea-retryable-replay-");
  const path = join(root, "vbmeta.img");
  await writeFile(path, androidVbmetaDescriptorCountOverflow());
  const { call } = await connectLocalToolsMcp({
    REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
  });
  try {
    expect((await call("open_binary", { path })).isError).not.toBe(true);
    const limited = await expectReplayContract(() =>
      call("inspect_artifact", {}),
    );
    expect(limited).toMatchObject({
      retryable: false,
      details: { reason: "limit", reader_limit: { can_increase: true } },
    });
  } finally {
    await call("close_binary", {});
  }
});
