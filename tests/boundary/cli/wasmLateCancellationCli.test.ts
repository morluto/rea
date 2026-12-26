import { cliOutcomeFromResult } from "../../../src/cliLogging.js";
import { EventEmitter } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { WasmArtifactService } from "../../../src/application/wasm/WasmArtifactService.js";
import * as commandCancellation from "../../../src/cli/commandCancellation.js";
import * as wasmComparison from "../../../src/application/wasm/WasmInterfaceComparisonService.js";
import { cliCommand } from "../../../src/cli/commandRegistry.js";
import { registerWasmCommands } from "../../../src/cli/wasmCommands.js";
import { silentLogger } from "../../../src/logger.js";
import { finishAnalysisCommand } from "../../../src/cli/finishAnalysisCommand.js";
import { ok } from "../../../src/domain/result.js";
import {
  wasmArtifactExecution,
  wasmArtifactFixture,
  wasmEvidenceFixture,
} from "../../fixtures/wasm/artifact.js";

it("delivers cancellation with completed WASM Evidence through the CLI boundary", async () => {
  const value = wasmArtifactFixture();
  const events = new EventEmitter();
  const service = new WasmArtifactService({
    close: () => Promise.resolve(),
    inspect: async (_input, options) => {
      await new Promise<void>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      return ok(wasmArtifactExecution(value));
    },
  });
  const command = commandCancellation.withCommandCancellation(
    (signal) =>
      finishAnalysisCommand(
        () => service.inspect({ path: value.artifact.path }, { signal }),
        service,
        "wabt-artifact",
        "inspect_wasm_artifact",
        signal,
      ).then((outcome) => cliOutcomeFromResult(outcome).value),
    {
      on: events.on.bind(events),
      off: events.off.bind(events),
    },
  );

  events.emit("SIGINT");
  await expect(command).resolves.toMatchObject({
    code: "cancelled",
    details: {
      partial_observation: {
        normalized_result: value,
        confidence: "observed",
      },
    },
  });
});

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
