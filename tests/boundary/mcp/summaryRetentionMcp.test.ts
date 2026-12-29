import { expect, it, vi } from "vitest";

import { TOOL_CONTRACTS } from "../../../src/contracts/toolContracts.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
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
  for (const call of calls)
    expect(
      parseMcpToolError(await client.callTool(call)).error,
      call.name,
    ).toMatchObject({
      code: "capability_unavailable",
      message: expect.stringMatching(
        /does not retain Evidence\. Select detail complete/u,
      ),
      details: { operation: call.name },
    });
  expect(execute).not.toHaveBeenCalled();
});
