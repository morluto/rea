import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import {
  artifactInventoryResultSchema,
  type ArtifactInventoryResult,
} from "../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { zipArchive } from "../../../src/domain/desktop/zipArchive.fixture.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const inventoryFromInspection = (
  response: unknown,
): ArtifactInventoryResult => {
  const inspection = artifactInspectionResultSchema.parse(
    parseEvidence(response).normalized_result,
  );
  return artifactInventoryResultSchema.parse(
    inspection.substeps[0]?.evidence.normalized_result,
  );
};

cliTest(
  "inventories JAR, WAR and EAR stored paths through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-carriers-");
    const jar = zipArchive([
      {
        name: "META-INF/MANIFEST.MF",
        data: "Manifest-Version: 1.0\r\nMulti-Release: true\r\n\r\n",
      },
      { name: "app/Version.class", data: "base" },
      { name: "META-INF/versions/11/app/Version.class", data: "override" },
    ]);
    const war = zipArchive([{ name: "WEB-INF/lib/dependency.jar", data: jar }]);
    const ear = zipArchive([{ name: "server.war", data: war }]);
    const cases = [
      {
        name: "archive.JAR",
        format: "jar",
        bytes: jar,
        member: "META-INF/versions/11/app/Version.class",
      },
      {
        name: "archive.war",
        format: "war",
        bytes: war,
        member: "WEB-INF/lib/dependency.jar",
      },
      { name: "archive.ear", format: "ear", bytes: ear, member: "server.war" },
      {
        name: "archive.zip",
        format: "zip",
        bytes: jar,
        member: "app/Version.class",
      },
      {
        name: "library.aar",
        format: "zip",
        bytes: zipArchive([
          { name: "AndroidManifest.xml", data: "<manifest/>" },
          { name: "classes.jar", data: jar },
        ]),
        member: "classes.jar",
      },
      {
        name: "archive.apk",
        format: "apk",
        bytes: zipArchive([
          { name: "AndroidManifest.xml", data: "<manifest/>" },
          { name: "classes.dex", data: "dex\n035\0" },
        ]),
        member: "classes.dex",
      },
    ];
    const { call } = await connectLocalToolsMcp();
    for (const { name, format, bytes, member } of cases) {
      const path = join(root, name);
      await writeFile(path, bytes);
      const result = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      const inventory = inventoryFromInspection(result.json);
      expect(inventory.manifest).toMatchObject({
        root_format: format,
        root_sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      expect(inventory.occurrences).toContainEqual(
        expect.objectContaining({ logical_path: member }),
      );

      const opened = await call("open_binary", { path });
      expect(opened.structuredContent).toMatchObject({ result: { format } });
      expect((await call("close_binary", {})).isError).not.toBe(true);
      const mcp = await call("inspect_artifact", { path });
      expect(mcp.isError, JSON.stringify(mcp)).toBeFalsy();
      expect(inventoryFromInspection(mcp.structuredContent)).toEqual(inventory);
    }
  },
);
