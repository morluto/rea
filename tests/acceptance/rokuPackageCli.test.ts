import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { rokuPackageFixture } from "../../src/roku/RokuPackage.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

// distinct-adapter: CLI covers artifact-to-tool discovery; MCP covers catalog,
// retained Evidence paging and per-call limit recovery.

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
