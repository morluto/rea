import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { toolContract } from "../../../src/contracts/toolContracts.js";
import { peImportsSchema } from "../../../src/domain/native/peImports.js";
import { peResourcesSchema } from "../../../src/domain/native/peResources.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import {
  explorerLikeResourceImage,
  kernel32LikeImportImage,
  KERNEL32_LIKE_DELAY_DLLS,
  KERNEL32_LIKE_DLLS,
  KERNEL32_LIKE_FUNCTIONS_PER_DLL,
  NAMED_RESOURCE_TYPES,
  namedResourceImage,
} from "../../fixtures/binaryDiagnostics/peSummaryImages.js";
import { clientProjections } from "../../fixtures/mcpClientProjection.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";

const DEFAULT_BUDGET_BYTES = 32_768;

const importsContract = toolContract("inspect_pe_imports");
const resourcesContract = toolContract("inspect_pe_resources");

interface BudgetedReply {
  readonly summary: {
    readonly operation: string;
    readonly normalized_result: {
      readonly kind: string;
      readonly parent_operation: string;
      readonly parent_evidence_id: string;
      readonly summary: Record<string, unknown>;
    };
  };
  readonly delivery: {
    readonly kind: string;
    readonly budget_bytes: number;
    readonly complete_bytes: number;
    readonly evidence_id: string;
    readonly next: {
      readonly operation: string;
      readonly arguments: unknown;
    };
  };
}

mcpTest(
  "summarizes kernel32-like imports and explorer-like resources over the default agent result budget",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("PE inspection must not start a deep provider");
    });
    const client = await mcp.connect(
      createServer(
        { kind: "session", session },
        { environment: testDeliveryEnvironment(process.env, "budgeted") },
      ),
      undefined,
      undefined,
      "budgeted",
    );
    try {
      const root = await createTestTempDirectory("rea-pe-summary-mcp-");
      const imports = join(root, "kernel32-like.dll");
      const resources = join(root, "explorer-like.exe");
      await writeFile(imports, kernel32LikeImportImage());
      await writeFile(resources, explorerLikeResourceImage());

      // Omitted detail: the summary with delivery facts, under the budget.
      const importsReply = await client.callTool({
        name: "inspect_pe_imports",
        arguments: { path: imports },
      });
      expect(
        importsReply.isError,
        JSON.stringify(importsReply.content),
      ).not.toBe(true);
      const importsBudgeted = clientProjections(importsReply) as BudgetedReply;
      expect(importsBudgeted.delivery).toMatchObject({
        kind: "agent-budget-summary",
        budget_bytes: DEFAULT_BUDGET_BYTES,
      });
      expect(importsBudgeted.delivery.complete_bytes).toBeGreaterThan(
        DEFAULT_BUDGET_BYTES,
      );
      expect(Buffer.byteLength(JSON.stringify(importsBudgeted))).toBeLessThan(
        DEFAULT_BUDGET_BYTES,
      );
      importsContract.outputSchema.parse(importsBudgeted.summary);
      const importsView = importsBudgeted.summary.normalized_result;
      expect(importsView).toMatchObject({
        kind: "summary",
        parent_operation: "inspect_pe_imports",
        parent_evidence_id: importsBudgeted.delivery.evidence_id,
        summary: {
          format: "pe32-plus",
          bits: 64,
          coverage: {
            status: "complete",
            examined_dlls: 220,
            imports: 200 * KERNEL32_LIKE_FUNCTIONS_PER_DLL,
            delay_imports: 20 * KERNEL32_LIKE_FUNCTIONS_PER_DLL,
          },
          issue_count: 0,
        },
      });
      // The DLL list is a bounded leading prefix that counts the rest.
      const dlls = importsView.summary.dlls as {
        readonly items: readonly {
          readonly name: string;
          readonly delay_load: boolean;
          readonly function_count: number;
        }[];
        readonly omitted: number;
      };
      expect(dlls.omitted).toBeGreaterThan(0);
      expect(dlls.items.length + dlls.omitted).toBe(220);
      expect(dlls.items).toEqual(
        [...KERNEL32_LIKE_DLLS, ...KERNEL32_LIKE_DELAY_DLLS]
          .slice(0, dlls.items.length)
          .map((name, index) => ({
            name,
            delay_load: index >= KERNEL32_LIKE_DLLS.length,
            function_count: KERNEL32_LIKE_FUNCTIONS_PER_DLL,
          })),
      );

      const resourcesReply = await client.callTool({
        name: "inspect_pe_resources",
        arguments: { path: resources },
      });
      expect(
        resourcesReply.isError,
        JSON.stringify(resourcesReply.content),
      ).not.toBe(true);
      const resourcesBudgeted = clientProjections(
        resourcesReply,
      ) as BudgetedReply;
      expect(resourcesBudgeted.delivery.kind).toBe("agent-budget-summary");
      expect(resourcesBudgeted.delivery.complete_bytes).toBeGreaterThan(
        DEFAULT_BUDGET_BYTES,
      );
      resourcesContract.outputSchema.parse(resourcesBudgeted.summary);
      expect(resourcesBudgeted.summary.normalized_result).toMatchObject({
        kind: "summary",
        parent_operation: "inspect_pe_resources",
        summary: {
          format: "pe32",
          coverage: { status: "complete", resources: 202 },
          resource_count: 202,
          icon_group_count: 0,
          types: {
            items: [
              { type: { kind: "id", id: 3 }, resource_count: 40 },
              { type: { kind: "id", id: 6 }, resource_count: 160 },
              { type: { kind: "id", id: 16 }, resource_count: 1 },
              { type: { kind: "id", id: 24 }, resource_count: 1 },
            ],
            omitted: 0,
          },
          languages: {
            items: [
              { language: { kind: "id", id: 1033 }, resource_count: 122 },
              { language: { kind: "id", id: 1041 }, resource_count: 80 },
            ],
            omitted: 0,
          },
        },
      });

      // Named identities are counted by their exact UTF-16 bytes, and a list
      // over its serialized bytes keeps a leading prefix and counts the rest.
      const named = join(root, "named-resources.exe");
      await writeFile(named, namedResourceImage());
      const namedReply = await client.callTool({
        name: "inspect_pe_resources",
        arguments: { path: named, detail: "summary" },
      });
      expect(namedReply.isError, JSON.stringify(namedReply.content)).not.toBe(
        true,
      );
      expect(
        Buffer.byteLength(JSON.stringify(namedReply.structuredContent)),
      ).toBeLessThan(DEFAULT_BUDGET_BYTES);
      const namedSummary = (
        resourcesContract.outputSchema.parse(namedReply.structuredContent) as {
          readonly normalized_result: {
            readonly summary: {
              readonly resource_count: number;
              readonly types: {
                readonly items: readonly unknown[];
                readonly omitted: number;
              };
              readonly languages: unknown;
            };
          };
        }
      ).normalized_result.summary;
      const nameIdentity = (name: string) => ({
        kind: "name",
        name,
        utf16le_hex: Buffer.from(name, "utf16le").toString("hex"),
      });
      expect(namedSummary.resource_count).toBe(80);
      expect(namedSummary.types.omitted).toBeGreaterThan(0);
      expect(namedSummary.types.items.length + namedSummary.types.omitted).toBe(
        NAMED_RESOURCE_TYPES.length,
      );
      expect(namedSummary.types.items).toEqual(
        NAMED_RESOURCE_TYPES.slice(0, namedSummary.types.items.length).map(
          (type) => ({ type: nameIdentity(type), resource_count: 2 }),
        ),
      );
      expect(namedSummary.languages).toEqual({
        items: expect.arrayContaining([
          { language: { kind: "id", id: 1033 }, resource_count: 40 },
          { language: nameIdentity("NEUTRAL"), resource_count: 40 },
        ]),
        omitted: 0,
      });

      // The retained parent pages through next without reopening the image.
      await rename(imports, `${imports}.moved`);
      const { next } = importsBudgeted.delivery;
      expect(next.operation).toBe("inspect_analysis_view");
      const page = await client.callTool({
        name: next.operation,
        arguments: next.arguments as Record<string, unknown>,
      });
      expect(page.isError, JSON.stringify(page.content)).not.toBe(true);
      expect(JSON.stringify(page.structuredContent)).toContain(
        "api-ms-win-core-set000-l1-1-0.dll",
      );
      await rename(`${imports}.moved`, imports);

      // detail complete returns the full Evidence with the same identity.
      const completeImports = await client.callTool({
        name: "inspect_pe_imports",
        arguments: { path: imports, detail: "complete" },
      });
      const importsEvidence = importsContract.outputSchema
        .safeExtend({ normalized_result: peImportsSchema })
        .parse(completeImports.structuredContent);
      expect(importsEvidence.evidence_id).toBe(
        importsBudgeted.delivery.evidence_id,
      );
      expect(importsEvidence.normalized_result.imports).toHaveLength(200);
      const completeResources = await client.callTool({
        name: "inspect_pe_resources",
        arguments: { path: resources, detail: "complete" },
      });
      const resourcesEvidence = resourcesContract.outputSchema
        .safeExtend({ normalized_result: peResourcesSchema })
        .parse(completeResources.structuredContent);
      expect(resourcesEvidence.evidence_id).toBe(
        resourcesBudgeted.delivery.evidence_id,
      );
      expect(resourcesEvidence.normalized_result.resources).toHaveLength(202);
    } finally {
      await session.close();
    }
  },
);
