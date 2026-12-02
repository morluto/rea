import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  uefiResultSchemas,
  type UefiExtractResult,
} from "../../../src/domain/uefi/uefiFirmwareAnalysis.js";
import { createServer } from "../../../src/server/createServer.js";
import { UefiAnalysisProvider } from "../../../src/uefi/UefiAnalysisProvider.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import {
  buildFfsFile,
  buildFv,
  buildImage,
  buildSection,
} from "../../fixtures/uefiImage.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { connectFixtureClient } from "../../support/mcp/mcpFixture.js";

const guidFor = (index: number): string =>
  `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

/** A small image with far more payloads than the caller's entry budget. */
const buildBudgetFixture = (): Buffer => {
  const files = Array.from({ length: 24 }, (_, index) =>
    buildFfsFile({
      guid: guidFor(index + 1),
      typeCode: 0x01,
      payload: buildSection(
        0x10,
        Buffer.from(`payload-${String(index)}`, "utf8"),
      ),
    }),
  );
  return buildImage({ volumes: [buildFv({ files }).buffer] });
};

it("reports one named output-budget limit fact through the in-memory MCP client", async () => {
  const root = await createTestTempDirectory("rea-uefi-budget-gap-mcp-");
  const imagePath = join(root, "image.fi");
  const outputDirectory = join(root, "out");
  await writeFile(imagePath, buildBudgetFixture());

  const provider = new UefiAnalysisProvider();
  const session = createTestBinarySession(() => {
    throw new Error(
      "the deep provider is not needed for standalone extraction",
    );
  });
  const resources: Array<{ close(): Promise<void> }> = [];
  const client = await connectFixtureClient(
    createServer(
      { kind: "fixed", analysis: session },
      { uefiAnalysis: provider },
    ),
    { name: "uefi-budget-gap", version: "1" },
    resources,
  );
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
      unit: "count",
      applies_at: "next_call",
    });
    expect(budget.limit?.required_value).toBeGreaterThan(5);
    expect(budget.remediation).toContain("max_output_files");
  } finally {
    await provider.close();
    await session.close();
    await Promise.all(resources.splice(0).map((resource) => resource.close()));
    await rm(root, { recursive: true, force: true });
  }
});
