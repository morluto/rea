import pino from "pino";
import { expect, it, vi } from "vitest";
import { runDirectAnalysis } from "../../../src/application/DirectAnalysis.js";
import { registerCoreBinaryCommands } from "../../../src/cli/coreBinaryCommands.js";
import type { CliInstance } from "../../../src/cli/types.js";
import { parseGhidraProgress } from "../../../src/ghidra/GhidraProgress.js";
import { composedWorkflowFixture } from "../../fixtures/composedWorkflowEvidence.js";
import { createCommandCli } from "../../support/cli/commandCli.js";

it.each([true, false])(
  "routes inspect progress to stderr and leaves evidence on stdout (profiled=%s)",
  async (profiled) => {
    const sample = parseGhidraProgress(
      "2026-12-05 11:39:39 INFO  (AnalysisProgressMonitor) Import sample active for 8s, Fixing up chained pointers..., phase 1209808/2213324 (54.7%), phase ETA 64.8s, last counter change 0.0s ago",
    );
    if (sample === undefined) throw new Error("fixture log must parse");
    const fixture = await composedWorkflowFixture({
      profiled,
      beforeHealth: async (reporter) => {
        await reporter?.report({
          message: "Ghidra fixture startup",
          phase: "ghidra_startup",
          completed: 0,
          total: null,
        });
      },
      beforeSummary: async (reporter) => {
        await reporter?.report(sample);
      },
    });
    const cli = createCommandCli();
    registerCoreBinaryCommands(
      cli as unknown as CliInstance,
      pino({ enabled: false }),
      (...args) => runDirectAnalysis(fixture.dependencies, ...args),
      { REA_GHIDRA_CHECKPOINT_MODE: "queue" },
    );
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    let stdout = "";
    try {
      await cli.serve(["inspect", fixture.path, "--json"], {
        env: {},
        stdout: (text) => {
          stdout += text;
        },
        exit: () => undefined,
      });
      expect(JSON.parse(stdout)).toMatchObject({
        operation: "binary_overview",
      });
      const lines = stderr.mock.calls.map(([line]) => JSON.parse(String(line)));
      if (!profiled)
        expect(lines[0]).toMatchObject({
          rea_progress: {
            phase: "ghidra_startup",
            message: "Ghidra fixture startup",
          },
        });
      expect(lines).toContainEqual({
        rea_progress: expect.objectContaining({
          phase: "ghidra_import",
          completed: 1209808,
          total: 2213324,
          pending: 1003516,
          percent: expect.closeTo(54.66, 1),
          etaSeconds: 64.8,
        }),
      });
      expect(fixture.calls).toContain("read_binary_inventory_summary");
    } finally {
      stderr.mockRestore();
    }
  },
);
