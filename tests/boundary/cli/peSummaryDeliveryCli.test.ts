import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";
import { z } from "zod";

import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { peImportsSchema } from "../../../src/domain/native/peImports.js";
import { peResourcesSchema } from "../../../src/domain/native/peResources.js";
import {
  explorerLikeResourceImage,
  kernel32LikeImportImage,
} from "../../fixtures/binaryDiagnostics/peSummaryImages.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
// distinct-adapter: CLI checks pageable saved Evidence after summary delivery and withholding the summary under a smaller budget. MCP checks kernel32-like import and explorer-like resource summaries with inline Evidence over the default agent result budget.

const DEFAULT_BUDGET_BYTES = 32_768;

const budgetedReplySchema = z.object({
  summary: z.object({
    normalized_result: z.object({
      kind: z.literal("summary"),
      parent_operation: z.string(),
      summary: z.record(z.string(), z.unknown()),
    }),
  }),
  evidence_bundle: z.object({ path: z.string() }),
  delivery: z.object({
    kind: z.literal("agent-budget-summary"),
    budget_bytes: z.number(),
    complete_bytes: z.number(),
    evidence_id: z.string(),
    next: z.object({
      operation: z.literal("inspect_analysis_view"),
      arguments: z.record(z.string(), z.unknown()),
    }),
  }),
});

for (const { command, operation, file, image, completeEvidence } of [
  {
    command: "inspect-pe-imports",
    operation: "inspect_pe_imports",
    file: "kernel32-like.dll",
    image: kernel32LikeImportImage,
    completeEvidence: contractNamed(
      BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
      "inspect_pe_imports",
    ).outputSchema.safeExtend({ normalized_result: peImportsSchema }),
  },
  {
    command: "inspect-pe-resources",
    operation: "inspect_pe_resources",
    file: "explorer-like.exe",
    image: explorerLikeResourceImage,
    completeEvidence: contractNamed(
      BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
      "inspect_pe_resources",
    ).outputSchema.safeExtend({ normalized_result: peResourcesSchema }),
  },
] as const)
  cliTest(
    `${command} prints the summary over the default budget and pages the saved Evidence`,
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-pe-summary-cli-");
      const path = join(root, file);
      await writeFile(path, image());
      const bundle = join(root, "evidence.json");
      const reply = await cli.run({
        delivery: "budgeted",
        arguments: [command, path, "--evidence_output", bundle, "--json"],
      });
      expect(reply.exitCode, reply.stderr).toBe(0);
      expect(Buffer.byteLength(reply.stdout)).toBeLessThan(
        DEFAULT_BUDGET_BYTES,
      );
      const budgeted = budgetedReplySchema.parse(reply.json);
      expect(budgeted.summary.normalized_result.parent_operation).toBe(
        operation,
      );
      expect(budgeted.delivery.budget_bytes).toBe(DEFAULT_BUDGET_BYTES);
      expect(budgeted.delivery.complete_bytes).toBeGreaterThan(
        DEFAULT_BUDGET_BYTES,
      );
      expect(budgeted.evidence_bundle.path).toBe(bundle);

      const request = join(root, "next.json");
      await writeFile(
        request,
        JSON.stringify(budgeted.delivery.next.arguments),
      );
      const page = await cli.run({
        arguments: ["inspect-analysis-view", request, "--json"],
      });
      expect(page.exitCode, page.stderr).toBe(0);
      const pageView = z
        .object({
          normalized_result: z.object({
            kind: z.literal("evidence-json"),
            parent_evidence_id: z.string(),
            text: z.string(),
          }),
        })
        .parse(page.json).normalized_result;
      expect(pageView.parent_evidence_id).toBe(budgeted.delivery.evidence_id);
      expect(pageView.text).toContain(
        `{"evidence_id":"${budgeted.delivery.evidence_id}"`,
      );

      const complete = await cli.run({
        delivery: "budgeted",
        arguments: [command, path, "--detail", "complete", "--json"],
      });
      expect(complete.exitCode, complete.stderr).toBe(0);
      const evidence = completeEvidence.parse(complete.json);
      expect(evidence.evidence_id).toBe(budgeted.delivery.evidence_id);
    },
  );

cliTest(
  "inspect-pe-imports withholds a summary over a smaller budget and keeps the saved Evidence pageable",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-summary-cli-small-");
    const path = join(root, "kernel32-like.dll");
    await writeFile(path, kernel32LikeImportImage());
    const bundle = join(root, "evidence.json");
    const reply = await cli.run({
      delivery: "budgeted",
      environment: { REA_AGENT_RESULT_BUDGET_BYTES: "8192" },
      arguments: [
        "inspect-pe-imports",
        path,
        "--evidence_output",
        bundle,
        "--json",
      ],
    });
    expect(reply.exitCode, reply.stderr).toBe(0);
    const json = reply.json as Record<string, unknown>;
    expect(Buffer.byteLength(JSON.stringify(json))).toBeLessThanOrEqual(8192);
    expect(json).not.toHaveProperty("summary");
    const delivery = budgetedReplySchema.shape.delivery.parse(json.delivery);
    expect(delivery.budget_bytes).toBe(8192);
    expect(json.delivery).toMatchObject({
      note: expect.stringContaining("its summary is over the budget too"),
    });
    const request = join(root, "next.json");
    await writeFile(request, JSON.stringify(delivery.next.arguments));
    const page = await cli.run({
      arguments: ["inspect-analysis-view", request, "--json"],
    });
    expect(page.exitCode, page.stderr).toBe(0);
    expect(page.json).toMatchObject({
      normalized_result: {
        kind: "evidence-json",
        parent_evidence_id: delivery.evidence_id,
      },
    });
  },
);
