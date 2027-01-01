import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import * as commandCancellation from "../../../src/cli/commandCancellation.js";
import * as wasmComparison from "../../../src/application/wasm/WasmInterfaceComparisonService.js";
import { cliCommand } from "../../../src/cli/commandRegistry.js";
import { registerWasmCommands } from "../../../src/cli/wasmCommands.js";
import { silentLogger } from "../../../src/logger.js";
import { wasmEvidenceFixture } from "../../fixtures/wasm/artifact.js";

it("delivers a completed WASM comparison after final-turn CLI cancellation", async () => {
  const source = wasmEvidenceFixture({
    state: "complete",
    issues: [],
    entries: [],
  });
  const cli = { name: "rea", serve: async () => undefined };
  registerWasmCommands(cli, silentLogger, {});
  const command = cliCommand(cli, "compare-wasm-interfaces");
  if (command?.source.kind !== "document")
    throw new Error("WASM comparison was not registered");
  const controller = new AbortController();
  const scope = vi
    .spyOn(commandCancellation, "withCommandCancellation")
    .mockImplementation((run) => run(controller.signal));
  const compare = wasmComparison.compareWasmInterfaces;
  const comparison = vi
    .spyOn(wasmComparison, "compareWasmInterfaces")
    .mockImplementation(async (...args) => {
      const pending = compare(...args);
      await nextTurn();
      controller.abort(new Error("cancel completed comparison"));
      return pending;
    });
  try {
    const response = await command.definition.run({
      args: {
        [command.source.description.key]: JSON.stringify({
          left: source,
          right: source,
          scope: "both",
        }),
      },
      options: {},
      structuredOutput: true,
      stdoutIsTerminal: false,
    });
    expect(response.failurePayload).toMatchObject({
      code: "cancelled",
      details: {
        partial_observation: {
          operation: "compare_wasm_interfaces",
          normalized_result: { coverage: "complete-within-inputs" },
        },
      },
    });
  } finally {
    comparison.mockRestore();
    scope.mockRestore();
  }
});
