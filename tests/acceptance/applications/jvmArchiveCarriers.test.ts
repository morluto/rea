import { createHash } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import {
  artifactExtractionResultSchema,
  artifactInventoryResultSchema,
  artifactRootOccurrence,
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

      const mcp = await call("inspect_artifact", { path });
      expect(mcp.isError, JSON.stringify(mcp)).toBeFalsy();
      expect(inventoryFromInspection(mcp.structuredContent)).toEqual(inventory);
    }
  },
);

cliTest(
  "reports JAR multi-release manifest decisions through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-manifest-");
    const active = "Manifest-Version: 1.0\r\nMulti-Release: true\r\n\r\n";
    const cases = [
      {
        members: [{ name: "meta-inf/Manifest.mf", data: active }],
        expected: {
          status: "present",
          multi_release: true,
          manifest_path: "meta-inf/Manifest.mf",
        },
      },
      {
        members: [
          {
            name: "META-INF/MANIFEST.MF",
            data: "Manifest-Version: 1.0\r\n\r\nName: x\r\nMulti-Release: true\r\n\r\n",
          },
        ],
        expected: {
          status: "present",
          multi_release: false,
          manifest_path: "META-INF/MANIFEST.MF",
        },
      },
      {
        members: [{ name: "./META-INF/MANIFEST.MF", data: active }],
        expected: {
          status: "absent",
          multi_release: false,
          manifest_path: null,
        },
      },
      {
        members: [
          { name: "META-INF/MANIFEST.MF", data: active },
          { name: "meta-inf/manifest.mf", data: active },
        ],
        expected: {
          status: "ambiguous",
          multi_release: null,
          manifest_path: null,
        },
      },
      {
        members: [
          { name: "META-INF/MANIFEST.MF", data: "Multi-Release true\r\n\r\n" },
        ],
        expected: {
          status: "malformed",
          multi_release: null,
          manifest_path: "META-INF/MANIFEST.MF",
        },
      },
    ];
    const { call } = await connectLocalToolsMcp();
    for (const [index, { members, expected }] of cases.entries()) {
      const path = join(root, `manifest-${index}.jar`);
      await writeFile(
        path,
        zipArchive([
          ...members,
          { name: "META-INF/versions/11/App.class", data: "fixture" },
        ]),
      );
      const result = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      const inventory = inventoryFromInspection(result.json);
      expect(artifactRootOccurrence(inventory)?.format_metadata).toMatchObject({
        kind: "jar-manifest",
        ...expected,
      });
      expect(inventory.occurrences).toContainEqual(
        expect.objectContaining({
          logical_path: "META-INF/versions/11/App.class",
        }),
      );

      const mcp = await call("inspect_artifact", { path });
      expect(mcp.isError, JSON.stringify(mcp)).toBeFalsy();
      expect(inventoryFromInspection(mcp.structuredContent)).toEqual(inventory);
    }
  },
);

cliTest(
  "extracts the effective stored JAR class by Java release through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-effective-class-");
    const path = join(root, "releases.jar");
    const eligible = "META-INF/versions/11/app/Main.class";
    await writeFile(
      path,
      zipArchive([
        {
          name: "META-INF/MANIFEST.MF",
          data: "Manifest-Version: 1.0\r\nMulti-Release: true\r\n\r\n",
        },
        { name: "app/Main.class", data: "base" },
        { name: eligible, data: "effective" },
        { name: "META-INF/versions/17/app/Main.class", data: "future" },
        { name: "META-INF/versions/016/app/Main.class", data: "invalid" },
      ]),
    );
    const { call } = await connectLocalToolsMcp();
    expect((await call("open_binary", { path })).isError).toBeFalsy();
    for (const { release, entry, data } of [
      { release: 8, entry: "app/Main.class", data: "base" },
      { release: 16, entry: eligible, data: "effective" },
    ]) {
      const selection = { internal_name: "app/Main", java_release: release };
      const output = join(root, `cli-${release}`);
      const result = await cli.run({
        arguments: [
          "extract-artifact",
          path,
          "--jar-class",
          JSON.stringify(selection),
          "--output-root",
          output,
          "--json",
        ],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      const cliResult = artifactExtractionResultSchema.parse(
        parseEvidence(result.json).normalized_result,
      );
      expect(cliResult.artifacts).toEqual([
        expect.objectContaining({
          relative_path: entry,
          sha256: createHash("sha256").update(data).digest("hex"),
        }),
      ]);
      expect(await readFile(join(output, entry), "utf8")).toBe(data);
      const mcpOutput = join(root, `mcp-${release}`);
      const mcp = await call("extract_artifact", {
        jar_class: selection,
        output_root: mcpOutput,
      });
      expect(mcp.isError, JSON.stringify(mcp)).toBeFalsy();
      const mcpResult = artifactExtractionResultSchema.parse(
        parseEvidence(mcp.structuredContent).normalized_result,
      );
      expect(mcpResult.artifacts).toEqual(cliResult.artifacts);
      expect(mcpResult.extraction_manifest.selected_occurrence_ids).toEqual(
        cliResult.extraction_manifest.selected_occurrence_ids,
      );
      expect(await readFile(join(mcpOutput, entry), "utf8")).toBe(data);
    }
  },
);

cliTest(
  "refuses selection when case-distinct manifest names make release selection ambiguous",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-jvm-unknown-effective-class-",
    );
    const path = join(root, "ambiguous.jar");
    const output = join(root, "output");
    await writeFile(
      path,
      zipArchive([
        { name: "META-INF/MANIFEST.MF", data: "Multi-Release: true\n\n" },
        { name: "meta-inf/manifest.mf", data: "Multi-Release: false\n\n" },
        { name: "app/Main.class", data: "base" },
        { name: "META-INF/versions/11/app/Main.class", data: "versioned" },
      ]),
    );
    const result = await cli.run({
      arguments: [
        "extract-artifact",
        path,
        "--jar-class",
        '{"internal_name":"app/Main","java_release":11}',
        "--output-root",
        output,
        "--json",
      ],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout + result.stderr).toContain(
      "manifest decision is unresolved",
    );
    await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
  },
);
