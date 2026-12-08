import { writeFile } from "node:fs/promises";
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
