import { cliCommand } from "../../../src/cli/commandRegistry.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import pino from "pino";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";

import { inspectAnalysisView } from "../../../src/application/analysisView/AnalysisViewService.js";
import { registerCoreBinaryCommands } from "../../../src/cli/coreBinaryCommands.js";
import { withCliEvidencePublication } from "../../../src/cli/cliEvidencePublication.js";
import type { CliInstance } from "../../../src/cli/types.js";
import { CLI_COMMANDS } from "../../../src/contracts/cliCommandNames.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import { functionDossierSchema } from "../../../src/domain/native/functionDossier.js";
import { ghidraFunctionDossier } from "../../../src/domain/ghidraValues.fixture.js";
import { ok } from "../../../src/domain/result.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const cannedCompleteEvidence = (dossier = ghidraFunctionDossier()) =>
  createEvidence(
    { path: "/fixtures/native.exe", format: "pe", sha256: "a".repeat(64) },
    { id: "ghidra", name: "Ghidra", version: "12.1.4" },
    {
      operation: "analyze_function",
      parameters: { procedure: "main" },
      result: functionDossierSchema.parse(dossier),
      rawResult: null,
    },
  );

const harness = (evidence = cannedCompleteEvidence()) => {
  const runDirectAnalysis = vi.fn<
    Parameters<typeof registerCoreBinaryCommands>[2]
  >(async () => ok(evidence));
  const cli = createCommandCli();
  registerCoreBinaryCommands(
    cli as unknown as CliInstance,
    pino({ enabled: false }),
    runDirectAnalysis,
    {},
  );
  const command = cliCommand(cli, CLI_COMMANDS.function)?.definition;
  if (command === undefined)
    throw new Error("function command was not registered");
  const argsSchema = command.args;
  const optionsSchema = command.options;
  if (
    !(argsSchema instanceof z.ZodObject) ||
    !(optionsSchema instanceof z.ZodObject)
  )
    throw new Error("function command has no input schemas");
  const invoke = async (options: Record<string, unknown>): Promise<unknown> =>
    (
      await command.run({
        args: argsSchema.parse({
          path: "/fixtures/native.exe",
          address: "main",
        }),
        options: optionsSchema.parse(options),
        structuredOutput: false,
        stdoutIsTerminal: false,
      })
    ).value;
  return { runDirectAnalysis, invoke };
};

it("defaults to the complete dossier and runs analysis", async () => {
  const h = harness();
  const out = (await h.invoke({})) as { operation?: string };
  expect(h.runDirectAnalysis).toHaveBeenCalledOnce();
  expect(out.operation).toBe("analyze_function");
  expect(
    (out as { normalized_result?: unknown }).normalized_result,
  ).toBeDefined();
});

it("summarizes an over-budget dossier when CLI detail is omitted", async () => {
  const dossier = ghidraFunctionDossier() as Record<string, unknown>;
  const h = harness(
    cannedCompleteEvidence({
      ...dossier,
      pseudocode: "x".repeat(40_000),
    }),
  );
  const out = (await withCliEvidencePublication(() => h.invoke({}), {
    agentBudgetSeed: "8192",
  })) as {
    summary?: { normalized_result?: { kind?: string } };
    delivery?: { kind?: string; budget_bytes?: number };
  };
  expect(out.summary?.normalized_result?.kind).toBe("summary");
  expect(out.delivery).toMatchObject({
    kind: "agent-budget-summary",
    budget_bytes: 8192,
  });
  const complete = await withCliEvidencePublication(
    () => h.invoke({ detail: "complete" }),
    { agentBudgetSeed: "8192" },
  );
  expect(complete).toMatchObject({ operation: "analyze_function" });
  expect(complete).not.toHaveProperty("delivery");
});

it("rejects summary delivery without --evidence_output before any analysis", async () => {
  const h = harness();
  const out = await h.invoke({ detail: "summary" });
  expect(h.runDirectAnalysis).not.toHaveBeenCalled();
  expect(out).toMatchObject({
    code: "invalid_request",
    details: {
      operation: "analyze_function",
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: ["evidence_output"],
          reason: "invalid_value",
        }),
      ]),
    },
  });
});

it("summary delivery returns the compact view and writes a bundle inspect-analysis-view pages", async () => {
  const h = harness();
  const directory = await createTestTempDirectory("rea-fn-detail-");
  const destination = join(directory, "complete.json");
  const out = (await h.invoke({
    detail: "summary",
    evidence_output: destination,
  })) as {
    summary: {
      normalized_result: { kind: string; parent_evidence_id: string };
    };
    evidence_bundle: { path: string; bytes: number };
  };
  expect(h.runDirectAnalysis).toHaveBeenCalledOnce();
  expect(h.runDirectAnalysis.mock.calls[0]?.[3]).toMatchObject({
    includeEvidenceSources: true,
  });
  expect(out.summary.normalized_result.kind).toBe("summary");
  expect(typeof out.summary.normalized_result.parent_evidence_id).toBe(
    "string",
  );
  expect(out.evidence_bundle.bytes).toBeGreaterThan(0);
  expect((await stat(destination)).size).toBeGreaterThan(0);
  const parentId = out.summary.normalized_result.parent_evidence_id;
  const page = await inspectAnalysisView({
    source: { kind: "evidence-file", path: destination, evidence_id: parentId },
    view: { kind: "native", facet: "pseudocode", offset: 0, limit: 16 },
  });
  if (!page.ok) throw page.error;
  expect(page.value.parameters).toMatchObject({ parent_evidence_id: parentId });
  expect(page.value.normalized_result).toMatchObject({
    kind: "native",
    item: {
      text: functionDossierSchema
        .parse(ghidraFunctionDossier())
        .pseudocode.slice(0, 16),
    },
  });
});
