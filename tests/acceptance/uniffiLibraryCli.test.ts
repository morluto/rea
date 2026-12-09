import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { uniffiLibrarySchema } from "../../src/domain/native/uniffiLibrary.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { engineLibrary } from "../fixtures/uniffiLibrary.js";
import { cliTest } from "../support/cli/cliFixture.js";

const completeEvidenceSchema = toolContract(
  "inspect_uniffi_library",
).outputSchema.safeExtend({ normalized_result: uniffiLibrarySchema });

const write = async () => {
  const path = join(
    await createTestTempDirectory("rea-uniffi-cli-"),
    "engine.dll",
  );
  await writeFile(path, engineLibrary());
  return path;
};

cliTest(
  "inspect-uniffi-library recovers objects and checksums",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: ["inspect-uniffi-library", await write(), "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = completeEvidenceSchema.parse(result.json).normalized_result;
    expect(report).toMatchObject({
      format: "pe",
      coverage: { status: "complete", exports: 7, uniffi_exports: 7 },
      namespaces: [{ name: "engine", contract_version: 26 }],
    });
  },
);

cliTest(
  "inspect-uniffi-library names the export budget it exhausted",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: [
        "inspect-uniffi-library",
        await write(),
        "--max-entries",
        "2",
        "--json",
      ],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      details: { limit: { parameter: "max_entries", effective_value: 2 } },
    });
  },
);
