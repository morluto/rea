import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import { uefiExtractionPageViewResultSchema } from "../../../src/domain/analysisView/summarySchemas/uefiExtractionSummarySchema.js";
import {
  uefiResultSchemas,
  type UefiExtractResult,
} from "../../../src/domain/uefi/uefiFirmwareAnalysis.js";
import { UEFI_FIRMWARE_LIMITS } from "../../../src/domain/uefi/uefiLimits.js";
import { createServer } from "../../../src/server/createServer.js";
import { UefiAnalysisProvider } from "../../../src/uefi/UefiAnalysisProvider.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { buildFfsFile, buildFv, buildImage } from "../../fixtures/uefiImage.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { connectFixtureClient } from "../../support/mcp/mcpFixture.js";

const guidFor = (index: number): string =>
  `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

/** A small image with far more payloads than the caller's entry budget. */
const buildBudgetFixture = (
  payloadSizes: readonly number[] = Array.from({ length: 24 }, () => 8),
): Buffer => {
  const files = payloadSizes.map((size, index) =>
    buildFfsFile({
      guid: guidFor(index + 1),
      typeCode: 0x01,
      payload: Buffer.alloc(size, 0x41 + (index % 26)),
    }),
  );
  return buildImage({ volumes: [buildFv({ files }).buffer] });
};

const connectUefiMcpClient = async (
  resources: Array<{ close(): Promise<void> }>,
) => {
  const provider = new UefiAnalysisProvider();
  const session = createTestBinarySession(() => {
    throw new Error(
      "the deep provider is not needed for standalone extraction",
    );
  });
  resources.push(provider, {
    close: async () => {
      await session.close();
    },
  });
  return connectFixtureClient(
    createServer({ kind: "session", session }, { uefiAnalysis: provider }),
    { name: "uefi-budget-gap", version: "1" },
    resources,
  );
};

it("reports one named output-budget limit fact through the in-memory MCP client", async () => {
  const root = await createTestTempDirectory("rea-uefi-budget-gap-mcp-");
  const imagePath = join(root, "image.fi");
  const outputDirectory = join(root, "out");
  await writeFile(imagePath, buildBudgetFixture());

  const resources: Array<{ close(): Promise<void> }> = [];
  const client = await connectUefiMcpClient(resources);
  try {
    const reply = await client.callTool({
      name: "extract_uefi_firmware",
      arguments: {
        path: imagePath,
        output_directory: outputDirectory,
        max_output_files: 5,
        detail: "complete",
      },
    });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    const evidence = parseEvidence(reply.structuredContent);
    const result = uefiResultSchemas.extract_uefi_firmware.parse(
      evidence.normalized_result,
    ) as UefiExtractResult;

    expect(result.files.length).toBeLessThanOrEqual(5);
    // The old producer emitted one size-truncated gap per withheld payload.
    expect(
      result.extraction_gaps.filter(({ kind }) => kind === "size-truncated"),
    ).toEqual([]);
    expect(result.extraction_gaps.length).toBeLessThan(20);
    expect(
      evidence.limitations?.some((line) => line.includes("max_output_files")),
    ).toBe(true);

    const budgets = result.extraction_gaps.filter(
      ({ kind }) => kind === "output-budget",
    );
    expect(budgets).toHaveLength(1);
    const budget = budgets[0];
    if (budget === undefined) throw new Error("Missing output-budget fact");
    expect(budget.detail).toContain("max_output_files 5");
    expect(budget.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_output_files",
      effective_value: 5,
      required_value: 24,
      unit: "count",
      applies_at: "next_call",
    });
    expect(budget.remediation).toContain("max_output_files");
    expect(budget.remediation).toContain("at least 24");
    expect(budget.remediation).not.toContain("above");
  } finally {
    await Promise.all(resources.splice(0).map((resource) => resource.close()));
    await rm(root, { recursive: true, force: true });
  }
});

it("counts all candidate files and keeps both exhausted controls when file and byte budgets stop payloads", async () => {
  const root = await createTestTempDirectory("rea-uefi-mixed-budget-mcp-");
  const imagePath = join(root, "mixed.fi");
  await writeFile(imagePath, buildBudgetFixture([1, 100, 1, 1]));

  const resources: Array<{ close(): Promise<void> }> = [];
  const client = await connectUefiMcpClient(resources);
  try {
    const reply = await client.callTool({
      name: "extract_uefi_firmware",
      arguments: {
        path: imagePath,
        output_directory: join(root, "out-bounded"),
        max_output_files: 2,
        max_output_bytes: 2,
        detail: "complete",
      },
    });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    const evidence = parseEvidence(reply.structuredContent);
    const result = uefiResultSchemas.extract_uefi_firmware.parse(
      evidence.normalized_result,
    ) as UefiExtractResult;

    expect(result.files).toHaveLength(2);
    expect(result.published_bytes).toBe(2);
    const budgets = result.extraction_gaps.filter(
      ({ kind }) => kind === "output-budget",
    );
    expect(budgets).toHaveLength(1);
    const budget = budgets[0];
    if (budget === undefined) throw new Error("Missing output-budget fact");
    expect(budget.detail).toContain("max_output_files 2 stopped 1");
    expect(budget.detail).toContain("max_output_bytes 2 stopped 1");
    expect(budget.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "max_output_files",
      effective_value: 2,
      required_value: 4,
      unit: "count",
      applies_at: "next_call",
    });
    expect(budget.remediation).toContain("max_output_files to at least 4");
    expect(budget.remediation).toContain(
      "max_output_bytes to at least 103 bytes",
    );
    expect(budget.remediation).not.toContain("above");
    expect(
      evidence.limitations?.some(
        (line) =>
          line.includes("max_output_files 2 (maximum 10000) stopped 1") &&
          line.includes("max_output_bytes 2 (maximum 268435456) stopped 1"),
      ),
    ).toBe(true);

    const recovered = await client.callTool({
      name: "extract_uefi_firmware",
      arguments: {
        path: imagePath,
        output_directory: join(root, "out-recovered"),
        max_output_files: 4,
        max_output_bytes: 103,
        detail: "complete",
      },
    });
    expect(recovered.isError, JSON.stringify(recovered.content)).not.toBe(true);
    const recoveredResult = uefiResultSchemas.extract_uefi_firmware.parse(
      parseEvidence(recovered.structuredContent).normalized_result,
    ) as UefiExtractResult;
    expect(recoveredResult.files).toHaveLength(4);
    expect(recoveredResult.published_bytes).toBe(103);
    expect(
      recoveredResult.extraction_gaps.filter(
        ({ kind }) => kind === "output-budget",
      ),
    ).toEqual([]);
  } finally {
    await Promise.all(resources.splice(0).map((resource) => resource.close()));
    await rm(root, { recursive: true, force: true });
  }
});

it("recommends a narrower target when max_output_files is at or required above its schema maximum", async () => {
  const root = await createTestTempDirectory("rea-uefi-ceiling-budget-mcp-");
  const imagePath = join(root, "over-ceiling.fi");
  const totalFiles = UEFI_FIRMWARE_LIMITS.maxOutputFiles + 1;
  await writeFile(
    imagePath,
    buildBudgetFixture(Array.from({ length: totalFiles }, () => 1)),
  );

  const resources: Array<{ close(): Promise<void> }> = [];
  const client = await connectUefiMcpClient(resources);
  try {
    // 1) Requirement exceeds the schema maximum even when the caller asked for fewer.
    const belowCeiling = await client.callTool({
      name: "extract_uefi_firmware",
      arguments: {
        path: imagePath,
        output_directory: join(root, "out-5"),
        max_output_files: 5,
        detail: "complete",
      },
    });
    expect(belowCeiling.isError, JSON.stringify(belowCeiling.content)).not.toBe(
      true,
    );
    const belowEvidence = parseEvidence(belowCeiling.structuredContent);
    const belowResult = uefiResultSchemas.extract_uefi_firmware.parse(
      belowEvidence.normalized_result,
    ) as UefiExtractResult;
    const belowBudget = belowResult.extraction_gaps.find(
      ({ kind }) => kind === "output-budget",
    );
    expect(belowBudget?.limit).toMatchObject({
      parameter: "max_output_files",
      effective_value: 5,
      maximum: UEFI_FIRMWARE_LIMITS.maxOutputFiles,
      required_value: totalFiles,
    });
    expect(belowBudget?.remediation).toContain(
      `max_output_files requires ${String(totalFiles)}, above its maximum`,
    );
    expect(belowBudget?.remediation).toContain("narrower");
    expect(belowBudget?.remediation).not.toContain("Raise");
    expect(
      belowEvidence.limitations?.some((line) => line.includes("larger limit")),
    ).toBe(false);

    // 2) Control is already at its default/schema maximum (10,000).
    // Request the gaps view directly so 10,000 file entries do not exceed the 10 MiB stdio response ceiling.
    const atCeiling = await client.callTool({
      name: "extract_uefi_firmware",
      arguments: {
        path: imagePath,
        output_directory: join(root, "out-max"),
        view: {
          kind: "uefi-extraction",
          collection: "gaps",
        },
      },
    });
    expect(atCeiling.isError, JSON.stringify(atCeiling.content)).not.toBe(true);
    const atCeilingEvidence = parseEvidence(atCeiling.structuredContent);
    const atCeilingView = uefiExtractionPageViewResultSchema.parse(
      atCeilingEvidence.normalized_result,
    );
    expect(atCeilingView.uefi_extraction.file_count).toBe(
      UEFI_FIRMWARE_LIMITS.maxOutputFiles,
    );
    const atCeilingBudget = atCeilingView.items.find(
      (
        item,
      ): item is Extract<
        (typeof atCeilingView.items)[number],
        { readonly kind: string }
      > => "kind" in item && item.kind === "output-budget",
    );
    expect(atCeilingBudget?.limit).toMatchObject({
      parameter: "max_output_files",
      effective_value: UEFI_FIRMWARE_LIMITS.maxOutputFiles,
      maximum: UEFI_FIRMWARE_LIMITS.maxOutputFiles,
      required_value: totalFiles,
    });
    expect(atCeilingBudget?.remediation).toContain(
      "max_output_files is already at its maximum",
    );
    expect(atCeilingBudget?.remediation).toContain("narrower");
    expect(atCeilingBudget?.remediation).not.toContain("Raise");
    expect(
      atCeilingEvidence.limitations?.some((line) =>
        line.includes("larger limit"),
      ),
    ).toBe(false);
  } finally {
    await Promise.all(resources.splice(0).map((resource) => resource.close()));
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
