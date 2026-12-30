import { expect, it } from "vitest";

import { toolContract } from "../../../src/contracts/toolContracts.js";
import { expandProviderCapabilities } from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { err, ok } from "../../../src/domain/result.js";
import { GhidraSessionError } from "../../../src/ghidra/GhidraSessionError.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";
import { connectGhidraMcp, ghidraFixtureResult } from "./ghidraMcpHarness.js";

it("keeps every Ghidra operation available after one procedure fails to decompile", async () => {
  const message = "Low-level Error: Bad instruction count exceeded";
  const harness = closedAfterTest(
    await connectGhidraMcp("ghidra-one-bad-decompile", (operation, input) =>
      Promise.resolve(
        operation === "procedure_pseudo_code" && input.procedure === "0x401000"
          ? err(
              GhidraSessionError.create(
                "remote",
                message,
                { remote_code: "decompile_failed" },
                { remoteCode: "decompile_failed" },
              ),
            )
          : ok(ghidraFixtureResult(operation, input)),
      ),
    ),
  );
  const availability = async () => {
    const status = await harness.mcp.callTool({
      name: "binary_session",
      arguments: {},
    });
    return expandProviderCapabilities(
      toolContract("binary_session").outputSchema.parse(
        status.structuredContent,
      ).result.capabilities,
    ).filter(({ provider }) => provider.id === "ghidra");
  };
  const before = await availability();
  expect(before.length).toBeGreaterThan(0);
  expect(before.every(({ available }) => available)).toBe(true);

  const failure = parseMcpToolError(
    await harness.mcp.callTool({
      name: "procedure_pseudo_code",
      arguments: { procedure: "0x401000" },
    }),
  ).error;
  expect(failure).toMatchObject({
    code: "execution_failure",
    retryable: false,
    message: `${message}. Only the decompiler failed for this procedure. The Ghidra session remains usable.`,
    details: {
      diagnostics: { remote_code: "decompile_failed" },
      related_operations: ["analyze_function"],
    },
  });
  expect(await availability()).toEqual(before);

  const retry = await harness.mcp.callTool({
    name: "procedure_pseudo_code",
    arguments: { procedure: "0x401020" },
  });
  expect(retry.isError, JSON.stringify(retry)).not.toBe(true);
  expect(parseEvidence(retry.structuredContent).normalized_result).toBe(
    "int fixture_main(void) { return 42; }",
  );
});
