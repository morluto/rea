import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { bamlDocumentSchema } from "../../src/domain/managed/baml.js";
import {
  baml,
  bamlDocument,
  knownProperty,
  knownType,
} from "../fixtures/baml.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const completeEvidenceSchema = toolContract(
  "inspect_baml",
).outputSchema.safeExtend({ normalized_result: bamlDocumentSchema });

const write = async () => {
  const path = join(
    await createTestTempDirectory("rea-baml-cli-"),
    "view.baml",
  );
  await writeFile(
    path,
    bamlDocument(
      baml.stringInfo(0, "Accent"),
      baml.elementStart(knownType("System.Windows.Controls.Border")),
      baml.propertyWithExtension(
        knownProperty("Border.Background"),
        -knownType("System.Windows.DynamicResourceExtension"),
        0,
      ),
      baml.elementStart(knownType("System.Windows.Controls.TextBlock")),
      baml.elementEnd(),
      baml.elementEnd(),
    ),
  );
  return path;
};

cliTest(
  "inspect-baml decodes elements and resource references",
  async ({ cli }) => {
    const path = await write();
    const result = await cli.run({
      arguments: ["inspect-baml", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = completeEvidenceSchema.parse(result.json).normalized_result;
    expect(report.elements.map(({ type }) => type)).toEqual([
      "System.Windows.Controls.Border",
      "System.Windows.Controls.TextBlock",
    ]);
    expect(report.resource_references).toEqual([
      {
        element: 0,
        property: "Border.Background",
        kind: "DynamicResource",
        key: "Accent",
      },
    ]);
  },
);

cliTest(
  "inspect-baml names the element budget it exhausted",
  async ({ cli }) => {
    const path = await write();
    const result = await cli.run({
      arguments: ["inspect-baml", path, "--max-elements", "1", "--json"],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      details: { limit: { parameter: "max_elements", effective_value: 1 } },
    });
  },
);

cliTest(
  "inspect-baml marks coverage partial when trailing bytes follow DocumentEnd",
  async ({ cli }) => {
    const cleanPath = await write();
    const trailingPath = `${cleanPath}.trailing.baml`;
    const cleanBytes = await readFile(cleanPath);
    await writeFile(
      trailingPath,
      Buffer.concat([cleanBytes, Buffer.alloc(16, 0xaa)]),
    );
    const cleanResult = await cli.run({
      arguments: ["inspect-baml", cleanPath, "--json"],
    });
    expect(cleanResult.exitCode, cleanResult.stderr).toBe(0);
    const cleanReport = completeEvidenceSchema.parse(
      cleanResult.json,
    ).normalized_result;
    expect(cleanReport.coverage.status).toBe("complete");
    expect(cleanReport.limitations).toEqual([]);

    const trailingResult = await cli.run({
      arguments: ["inspect-baml", trailingPath, "--json"],
    });
    expect(trailingResult.exitCode, trailingResult.stderr).toBe(0);
    const trailingReport = completeEvidenceSchema.parse(
      trailingResult.json,
    ).normalized_result;
    expect(trailingReport.elements).toEqual(cleanReport.elements);
    expect(cleanReport.resource_references).not.toHaveLength(0);
    expect(trailingReport.bindings).toEqual(cleanReport.bindings);
    expect(trailingReport.resource_references).toEqual(
      cleanReport.resource_references,
    );
    expect(trailingReport.coverage).toEqual({
      ...cleanReport.coverage,
      status: "partial",
    });
    expect(trailingReport.limitations).toEqual([
      "16 byte(s) follow DocumentEnd and were not read.",
    ]);
  },
);
