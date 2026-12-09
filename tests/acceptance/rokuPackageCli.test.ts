import { rokuPackageSchema } from "../../src/domain/roku/rokuPackage.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { ROKU_PACKAGE_TOOL_CONTRACTS } from "../../src/contracts/roku/rokuPackageToolContracts.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { rokuPackageFixture } from "../../src/roku/RokuPackage.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const rokuContract = contractNamed(
  ROKU_PACKAGE_TOOL_CONTRACTS,
  "inspect_roku_package",
);
const completeRokuEvidenceSchema = rokuContract.outputSchema.safeExtend({
  normalized_result: rokuPackageSchema,
});

cliTest(
  "inspects a Roku developer package from the command line",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-roku-cli-");
    const path = join(root, "channel.zip");
    await writeFile(path, await rokuPackageFixture());
    const result = await cli.run({
      arguments: [
        "inspect-roku-package",
        path,
        "--max-source-bytes",
        "4096",
        "--json",
      ],
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const evidence = completeRokuEvidenceSchema.parse(
      parseEvidence(result.json),
    );
    expect(evidence.parameters).toMatchObject({ max_source_bytes: 4096 });
    expect(evidence.normalized_result.identity?.version).toBe("2.1.00042");
    expect(
      evidence.normalized_result.components.map((component) => [
        component.name,
        component.extends_component,
      ]),
    ).toEqual([
      ["HomeScene", true],
      ["BaseScene", false],
    ]);
  },
);

cliTest("fails on a file that is not a ZIP", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-roku-cli-");
  const path = join(root, "channel.pkg");
  await writeFile(path, Buffer.alloc(64, 0x41));
  const result = await cli.run({
    arguments: ["inspect-roku-package", path, "--json"],
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout + result.stderr).toContain("signed .pkg");
});

cliTest(
  "inspect-artifact suggests the Roku reader for a channel ZIP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-roku-cli-");
    const path = join(root, "channel.zip");
    await writeFile(path, await rokuPackageFixture());
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(inspected.json).normalized_result,
    );
    expect(inspection.next_probes.map((probe) => probe.operation)).toContain(
      "inspect_roku_package",
    );
  },
);
