import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { requireAnalysisViewRetention } from "../../../src/application/analysisView/AnalysisViewRetention.js";
import { TOOL_CONTRACTS } from "../../../src/contracts/toolContracts.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { erlangBeamFixture } from "../../../src/erlang/Beam.fixture.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fixtureClient } from "../../support/mcp/mcpFixture.js";

const summaryCalls = TOOL_CONTRACTS.flatMap(
  ({ name, inputSchema, examples }) => {
    if (name === "inspect_analysis_view") return [];
    const { view: _view, ...input }: Record<string, unknown> = {
      ...examples[0]?.input,
    };
    const selected = [
      { ...input, detail: "summary" },
      { ...input, view: { kind: "summary" } },
    ].find((candidate) => inputSchema.safeParse(candidate).success);
    return selected === undefined ? [] : [{ name, arguments: selected }];
  },
);

it("refuses every summary before reading anything when the server retains no Evidence", async () => {
  const session = createTestBinarySession(() => {
    throw new Error("A refused summary must not open a provider");
  });
  const execute = vi.spyOn(session, "execute");
  const client = await fixtureClient(
    createServer({ kind: "fixed", analysis: session }),
    session,
  );
  const { tools } = await client.listTools();
  const served = new Set(tools.map(({ name }) => name));
  const calls = summaryCalls.filter(({ name }) => served.has(name));
  expect(calls.map(({ name }) => name)).toEqual(
    expect.arrayContaining([
      "analyze_javascript_application",
      "compare_source_to_bundle",
      "frida_session_status",
      "gdb_console",
      "inspect_android_package",
      "inspect_apk_signature",
      "inspect_evm_interface",
      "inspect_go_binary",
      "inspect_il2cpp_metadata",
      "inspect_web_page",
      "inspect_with_objdump",
      "list_procedures",
      "procedure_pseudo_code",
    ]),
  );
  for (const call of calls) {
    const refused = requireAnalysisViewRetention(call.name, {
      recordEvidence: undefined,
      evidenceById: undefined,
    });
    if (refused.ok) throw new Error("Missing retention was accepted");
    const refusal = projectAnalysisError(refused.error);
    expect(
      parseMcpToolError(await client.callTool(call)).error,
      call.name,
    ).toMatchObject({
      code: "capability_unavailable",
      message: refusal.message,
      details: { operation: call.name },
    });
  }
  expect(execute).not.toHaveBeenCalled();
});

it("does not require retention for a complete BEAM result", async () => {
  const path = join(await createTestTempDirectory("rea-complete-"), "a.beam");
  await writeFile(path, erlangBeamFixture("without_retention"));
  const session = createTestBinarySession(() => {
    throw new Error("BEAM inspection must not open a provider");
  });
  const client = await fixtureClient(
    createServer({ kind: "fixed", analysis: session }),
    session,
  );
  for (const detail of [{}, { detail: "complete" }]) {
    const complete = await client.callTool({
      name: "inspect_erlang_beam",
      arguments: { path, ...detail },
    });
    expect(complete.isError, JSON.stringify(complete)).not.toBe(true);
    expect(
      parseEvidence(complete.structuredContent).normalized_result,
    ).toMatchObject({ module: "without_retention" });
  }
});
