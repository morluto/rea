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
import { artifactComparisonResultSchema } from "../../../src/domain/artifactComparison.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import {
  unicodePathExtra,
  zipArchive,
} from "../../../src/domain/desktop/zipArchive.fixture.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { artifactOccurrenceAt } from "../../fixtures/artifactEvidence.js";
import { javaClassFile } from "../../fixtures/javaClassFile.js";
import { lazyLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { rewriteZipMemberName } from "../../fixtures/zipNames.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { callOk } from "../../support/mcp/toolResult.js";
import { expectCliEvidence } from "../../support/cli/expectCliEvidence.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const sharedMcp = lazyLocalToolsMcp();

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
        classSelection: true,
      },
      {
        name: "library-sources.jar",
        format: "jar",
        bytes: zipArchive([
          { name: "app/Main.java", data: "package app; class Main {}" },
        ]),
        member: "app/Main.java",
      },
      {
        name: "display-only.jar",
        format: "jar",
        bytes: zipArchive([
          {
            name: "app/Main.CLASS",
            data: "resource",
            centralExtra: unicodePathExtra("app/Main.CLASS", "app/Main.class"),
          },
        ]),
        member: "app/Main.class",
      },
      {
        name: "stored-class.jar",
        format: "jar",
        bytes: zipArchive([
          {
            name: "app/Main.class",
            data: "class",
            centralExtra: unicodePathExtra("app/Main.class", "resource.bin"),
          },
        ]),
        member: "resource.bin",
        classSelection: true,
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
    const { call } = await sharedMcp();
    for (const { name, format, bytes, member, classSelection } of cases) {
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
      for (const raw of [result.json, mcp.structuredContent]) {
        const report = artifactInspectionResultSchema.parse(
          parseEvidence(raw).normalized_result,
        );
        const extraction = report.next_probes.find(
          (probe) => probe.operation === "extract_artifact",
        );
        if (classSelection)
          expect(extraction).toMatchObject({
            authority: "artifact-bytes",
            rationale: expect.stringContaining("jar_class"),
          });
        else if (format === "jar" || format === "war" || format === "ear") {
          expect(extraction?.rationale).toContain("occurrence_ids");
          expect(extraction?.rationale).not.toContain("jar_class");
        } else expect(extraction?.rationale ?? "").not.toContain("jar_class");
      }
    }
  },
);

cliTest(
  "keeps later JAR members after a manifest CRC failure only on explicit continuation",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jar-crc-");
    const path = join(root, "broken.jar");
    const name = "meta-inf/Manifest.mf";
    const sibling = "META-INF/versions/11/App.class";
    const bytes = javaClassFile();
    const archive = zipArchive([
      { name, data: "Multi-Release: true\r\n\r\n", crc: 0 },
      { name: sibling, data: bytes },
    ]);
    await writeFile(path, archive);
    const { call } = await sharedMcp();
    const strict = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(strict.exitCode).not.toBe(0);
    expect(strict.json).toMatchObject({
      code: "unsupported_target",
      message: expect.stringMatching(/CRC32.*record-and-continue/),
    });
    expect((await call("inspect_artifact", { path })).isError).toBe(true);
    const policy = "record-and-continue";
    const result = await cli.run({
      arguments: [
        "inspect-artifact",
        path,
        "--integrity-policy",
        policy,
        "--json",
      ],
    });
    const mcp = await call("inspect_artifact", {
      path,
      integrity_policy: policy,
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(mcp.isError, JSON.stringify(mcp)).toBeFalsy();
    const inventory = inventoryFromInspection(result.json);
    expect(inventoryFromInspection(mcp.structuredContent)).toEqual(inventory);
    expect(artifactRootOccurrence(inventory)?.format_metadata).toEqual({
      kind: "jar-manifest",
      stored_name_overrides: "recorded",
      status: "unreadable",
      manifest_path: name,
      multi_release: null,
      limit_bytes: null,
    });
    const damaged = artifactOccurrenceAt(inventory, name);
    expect(damaged).toMatchObject({
      artifact_id: null,
      hash_status: "unavailable",
      limitations: expect.arrayContaining([expect.stringContaining("CRC32")]),
    });
    const intact = artifactOccurrenceAt(inventory, sibling);
    expect(intact.hash_status).toBe("verified");
    expect(
      inventory.nodes.find((node) => node.artifact_id === intact.artifact_id)
        ?.sha256,
    ).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect((await call("open_binary", { path })).isError).toBeFalsy();
    for (const member of [damaged, intact]) {
      const cliRoot = join(root, `cli-${member.hash_status}`);
      const mcpRoot = join(root, `mcp-${member.hash_status}`);
      const extracted = await cli.run({
        arguments: [
          "extract-artifact",
          path,
          "--integrity-policy",
          policy,
          "--occurrence-id",
          member.occurrence_id,
          "--output-root",
          cliRoot,
          "--json",
        ],
      });
      const response = await call("extract_artifact", {
        integrity_policy: policy,
        occurrence_ids: [member.occurrence_id],
        output_root: mcpRoot,
      });
      if (member === damaged) {
        expect(extracted.exitCode).not.toBe(0);
        expect(response.isError).toBe(true);
        for (const output of [cliRoot, mcpRoot])
          await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
        expect(response.isError, JSON.stringify(response)).toBeFalsy();
        for (const output of [cliRoot, mcpRoot])
          expect((await readFile(join(output, sibling))).equals(bytes)).toBe(
            true,
          );
      }
    }
    expect((await readFile(path)).equals(archive)).toBe(true);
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
    const { call } = await sharedMcp();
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
        stored_name_overrides: "recorded",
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
  "extracts effective stored JAR classes by Java release through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-effective-class-");
    const path = join(root, "releases.jar");
    const eligible = "META-INF/versions/11/app/Main.class";
    const displayed = "other.class";
    const companion = "app/Main$Options.class";
    await writeFile(
      path,
      zipArchive([
        {
          name: "META-INF/MANIFEST.MF",
          data: "Manifest-Version: 1.0\r\nMulti-Release: true\r\n\r\n",
        },
        { name: "app/Main.class", data: "base" },
        {
          name: "META-INF/versions/17/app/Stored.class",
          data: "stored",
          centralExtra: unicodePathExtra(
            "META-INF/versions/17/app/Stored.class",
            displayed,
          ),
        },
        { name: companion, data: "options" },
        { name: eligible, data: "effective" },
        { name: "META-INF/versions/9/app/Main.class/" },
        { name: "META-INF/versions/17/app/Main.class", data: "future" },
        { name: "META-INF/versions/016/app/Main.class", data: "invalid" },
      ]),
    );
    const { call } = await sharedMcp();
    await callOk(call, "open_binary", { path });
    for (const { internalName, release, files } of [
      {
        internalName: "app/Main",
        release: 8,
        files: [{ entry: "app/Main.class", data: "base" }],
      },
      {
        internalName: "app/Main",
        release: 9,
        files: [{ entry: "app/Main.class", data: "base" }],
      },
      {
        internalName: "app/Main",
        release: 16,
        files: [{ entry: eligible, data: "effective" }],
      },
      {
        internalName: "app/Stored",
        release: 17,
        files: [{ entry: displayed, data: "stored" }],
      },
      {
        internalName: ["app/Main", "app/Stored", "app/Main$Options"],
        release: 21,
        files: [
          { entry: "META-INF/versions/17/app/Main.class", data: "future" },
          { entry: companion, data: "options" },
          { entry: displayed, data: "stored" },
        ],
      },
    ]) {
      const selection = { internal_name: internalName, java_release: release };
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
      expect(cliResult.artifacts).toEqual(
        files.map(({ entry, data }) =>
          expect.objectContaining({
            relative_path: entry,
            sha256: createHash("sha256").update(data).digest("hex"),
          }),
        ),
      );
      expect(
        cliResult.extraction_manifest.selected_occurrence_ids,
      ).toHaveLength(files.length);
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
      for (const directory of [output, mcpOutput])
        for (const { entry, data } of files)
          expect(await readFile(join(directory, entry), "utf8")).toBe(data);
    }
  },
);

cliTest(
  "compares the JAR lookup name independently of display path and content",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jar-name-comparison-");
    const { call } = await sharedMcp();
    const expectedPath = "café.class";
    const left = join(root, "regular.jar");
    const right = join(root, "alias.jar");
    const invalid = join(root, "invalid.jar");
    const decomposed = join(root, "decomposed.jar");
    await writeFile(
      decomposed,
      zipArchive([{ name: expectedPath.normalize("NFD"), data: "class" }]),
    );
    await writeFile(left, zipArchive([{ name: expectedPath, data: "class" }]));
    await writeFile(
      right,
      zipArchive([
        {
          name: "other.class",
          data: "class",
          centralExtra: unicodePathExtra("other.class", expectedPath),
        },
      ]),
    );
    const placeholder = "xxxx.class";
    const raw = Buffer.from("caf\x82.class", "latin1");
    await writeFile(
      invalid,
      rewriteZipMemberName(
        zipArchive([{ name: placeholder, data: "class" }]),
        placeholder,
        raw,
      ),
    );
    for (const [other, classification, dimension] of [
      [right, "changed", "metadata"],
      [decomposed, "changed", "metadata"],
      [invalid, "unknown", "availability"],
    ] as const) {
      const args = {
        left: { kind: "path", path: left },
        right: { kind: "path", path: other },
      };
      const compared = await cli.run({
        arguments: ["compare-artifacts", JSON.stringify(args), "--json"],
      });
      expect(compared.exitCode, compared.stdout + compared.stderr).toBe(0);
      const response = await callOk(call, "compare_artifacts", args);
      for (const result of [
        expectCliEvidence(compared.json),
        parseEvidence(response.structuredContent),
      ]) {
        const comparison = artifactComparisonResultSchema.parse(
          result.normalized_result,
        );
        const change = comparison.changes.find(
          (row) => row.logical_path === expectedPath,
        );
        expect(change).toMatchObject({
          classification,
          dimensions: [dimension],
        });
        expect(change?.left_artifact_id).toBe(change?.right_artifact_id);
      }
    }
  },
);

const manifest = {
  name: "META-INF/MANIFEST.MF",
  data: "Multi-Release: true\n\n",
};
const ambiguousManifest = [
  manifest,
  { name: "meta-inf/manifest.mf", data: "Multi-Release: false\n\n" },
];
const base = { name: "app/Main.class", data: "base" };
const override = {
  name: "META-INF/versions/11/app/Main.class",
  data: "versioned",
};

for (const { name, members, reason, names } of [
  {
    name: "missing companion",
    members: [manifest, base, override],
    names: ["app/Main", "app/Missing"],
    reason: "app/Missing.class",
  },
  {
    name: "two names selecting the same file",
    members: [manifest, base, override],
    names: ["app/Main", "META-INF/versions/11/app/Main"],
    reason: "same JAR entry",
  },
  {
    name: "ambiguous manifest",
    members: [...ambiguousManifest, base, override],
    reason: "manifest decision is unresolved",
  },
  {
    name: "version-only candidate with ambiguous manifest",
    members: [...ambiguousManifest, override],
    reason: "manifest decision is unresolved",
  },
  {
    name: "missing companion with ambiguous manifest",
    members: [
      ...ambiguousManifest,
      base,
      override,
      { name: "META-INF/versions/17/app/Missing.class", data: "later" },
    ],
    names: ["app/Main", "app/Missing"],
    reason:
      "no effective JAR entry for the selected Java release (app/Missing.class)",
  },
  {
    name: "display-only match",
    members: [
      {
        name: "other.class",
        data: "other",
        centralExtra: unicodePathExtra("other.class", base.name),
      },
    ],
    reason: "no effective JAR entry",
  },
  {
    name: "symlink override",
    members: [
      manifest,
      base,
      { ...override, madeBy: 3 << 8, external: (0o120777 << 16) >>> 0 },
    ],
    reason: "not a regular file",
  },
  {
    name: "duplicate override",
    members: [manifest, base, override, { ...override, data: "duplicate" }],
    reason: "duplicate occurrences",
  },
]) {
  cliTest("refuses effective JAR selection for " + name, async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-jvm-unknown-effective-class-",
    );
    const path = join(root, "selection.jar");
    const output = join(root, "output");
    const selection = { internal_name: names ?? "app/Main", java_release: 11 };
    await writeFile(path, zipArchive(members));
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
    expect(result.exitCode, name).toBe(1);
    expect(result.json).toMatchObject({
      code: "artifact_operation_failed",
      message: expect.stringContaining(reason),
    });
    await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
    const { call } = await sharedMcp();
    await callOk(call, "open_binary", { path });
    const mcp = await call("extract_artifact", {
      jar_class: selection,
      output_root: output,
    });
    expect(parseMcpToolError(mcp).error).toMatchObject({
      code: "artifact_operation_failed",
      message: expect.stringContaining(reason),
    });
    await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
  });
}

cliTest(
  "keeps Java 8 base selection but refuses to guess a release after a manifest CRC failure",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jar-selection-crc-");
    const path = join(root, "selection.jar");
    await writeFile(
      path,
      zipArchive([{ ...manifest, crc: 0 }, base, override]),
    );
    const { call } = await sharedMcp();
    await callOk(call, "open_binary", { path });
    const policy = "record-and-continue";
    for (const release of [8, 11]) {
      const selection = { internal_name: "app/Main", java_release: release };
      const cliRoot = join(root, `cli-${release}`);
      const mcpRoot = join(root, `mcp-${release}`);
      const result = await cli.run({
        arguments: [
          "extract-artifact",
          path,
          "--integrity-policy",
          policy,
          "--jar-class",
          JSON.stringify(selection),
          "--output-root",
          cliRoot,
          "--json",
        ],
      });
      const mcp = await call("extract_artifact", {
        jar_class: selection,
        integrity_policy: policy,
        output_root: mcpRoot,
      });
      if (release === 8) {
        expect(result.exitCode, result.stdout + result.stderr).toBe(0);
        expect(mcp.isError, JSON.stringify(mcp)).toBeFalsy();
        for (const output of [cliRoot, mcpRoot])
          expect(await readFile(join(output, base.name), "utf8")).toBe(
            base.data,
          );
      } else {
        const error = {
          code: "artifact_operation_failed",
          message: expect.stringContaining("manifest decision is unresolved"),
        };
        expect(result.exitCode).toBe(1);
        expect(result.json).toMatchObject(error);
        expect(parseMcpToolError(mcp).error).toMatchObject(error);
        for (const output of [cliRoot, mcpRoot])
          await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
      }
    }
  },
);

cliTest(
  "rejects invalid JAR class names at the request field before inventory",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jar-class-name-");
    const path = join(root, "app.jar");
    const output = join(root, "output");
    await writeFile(path, zipArchive([base]));
    const selection = { internal_name: "app.Main", java_release: 17 };
    const error = {
      code: "invalid_request",
      details: {
        issues: [
          {
            path: ["jar_class", "internal_name"],
            message: expect.stringContaining("app/Main"),
          },
        ],
      },
    };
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
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [
        {
          path: "jarClass.internal_name",
          missing: false,
          message: expect.stringContaining("app/Main"),
        },
      ],
    });
    const { call } = await sharedMcp();
    await callOk(call, "open_binary", { path });
    await writeFile(path, "changed after admission");
    for (const [internal_name, suffix] of [
      [[], []],
      [["app/Main", "app/Main"], []],
      [["app/Main", "app.Missing"], [1]],
    ] as const) {
      const response = await call("extract_artifact", {
        jar_class: { ...selection, internal_name },
        output_root: output,
      });
      expect(parseMcpToolError(response).error).toMatchObject({
        code: "invalid_request",
        details: {
          issues: [{ path: ["jar_class", "internal_name", ...suffix] }],
        },
      });
    }
    for (const internal_name of [
      "",
      "app.Main",
      "app/Main.class",
      "app//Main",
      "/Main",
      "app/",
      "app\\Main",
      "[Lapp/Main",
      "app/Main;",
      "app/\0",
      "app/\ud800",
    ]) {
      const response = await call("extract_artifact", {
        jar_class: { ...selection, internal_name },
        output_root: output,
      });
      expect(parseMcpToolError(response).error, internal_name).toMatchObject(
        error,
      );
    }
    await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

const realArchives = process.env.REA_TEST_JVM_ARCHIVES;

cliTest.skipIf(realArchives === undefined)(
  "walks a JAR and an EAR through nested archives and matches JDK class lookups",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-jvm-nested-");
    const { call } = await sharedMcp();
    const fixture = (name: string) => join(realArchives!, name);
    let step = 0;
    const extract = async (
      path: string,
      entry: string,
      expected: Buffer,
      release?: number,
    ) => {
      const original = await readFile(path);
      const label = String(++step);
      const cliOutput = join(root, "cli-" + label);
      const mcpOutput = join(root, "mcp-" + label);
      const inspect = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(inspect.exitCode, inspect.stderr).toBe(0);
      const inventory = inventoryFromInspection(inspect.json);
      await callOk(call, "open_binary", { path });
      const active = await callOk(call, "inspect_artifact");
      expect(inventoryFromInspection(active.structuredContent)).toEqual(
        inventory,
      );
      const outputs = new Map([[entry, expected]]);
      if (release === 17) {
        expect(inventory.occurrences).toContainEqual(
          expect.objectContaining({
            logical_path: "META-INF/versions/11/example/Version.class",
          }),
        );
        const base = await readFile(fixture("companion.class"));
        const name = await readFile(fixture("companion.entry"), "utf8");
        expect(name).toBe("example/Companion.class");
        expect(base.readUInt16BE(6)).toBe(52);
        outputs.set(name, base);
      }
      const ids = [...outputs.keys()].map((name) => {
        const selected = inventory.occurrences.find(
          (row) => row.logical_path === name,
        );
        if (selected === undefined)
          throw new Error("Missing JDK member " + name);
        return selected.occurrence_id;
      });
      const selection =
        release === undefined
          ? { occurrence_ids: ids }
          : {
              jar_class: {
                internal_name:
                  outputs.size === 1
                    ? "example/Version"
                    : ["example/Version", "example/Companion"],
                java_release: release,
              },
            };
      const args =
        selection.jar_class === undefined
          ? ["--occurrence-id", ids[0]!]
          : ["--jar-class", JSON.stringify(selection.jar_class)];
      const result = await cli.run({
        arguments: [
          "extract-artifact",
          path,
          ...args,
          "--output-root",
          cliOutput,
          "--json",
        ],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      const mcp = await callOk(call, "extract_artifact", {
        ...selection,
        output_root: mcpOutput,
      });
      for (const [output, raw] of [
        [cliOutput, result.json],
        [mcpOutput, mcp.structuredContent],
      ] as const) {
        const extracted = artifactExtractionResultSchema.parse(
          parseEvidence(raw).normalized_result,
        );
        expect(extracted.containment_verified).toBe(true);
        expect(
          extracted.extraction_manifest.selected_occurrence_ids.toSorted(),
        ).toEqual(ids.toSorted());
        expect(extracted.artifacts).toHaveLength(outputs.size);
        for (const [name, bytes] of outputs) {
          expect(extracted.artifacts).toContainEqual(
            expect.objectContaining({
              relative_path: name,
              sha256: createHash("sha256").update(bytes).digest("hex"),
            }),
          );
          expect((await readFile(join(output, name))).equals(bytes)).toBe(true);
        }
      }
      expect((await readFile(path)).equals(original)).toBe(true);
      return join(cliOutput, entry);
    };
    const library = await readFile(fixture("library.jar"));
    await extract(fixture("desktop.jar"), "lib/library.jar", library);
    const war = await extract(
      fixture("server.ear"),
      "app.war",
      await readFile(fixture("app.war")),
    );
    const baseClass = await readFile(fixture("8.class"));
    await extract(war, "WEB-INF/classes/example/Version.class", baseClass);
    const nested = await extract(war, "WEB-INF/lib/library.jar", library);
    for (const release of [8, 11, 17, 21]) {
      const entry = await readFile(fixture(String(release) + ".entry"), "utf8");
      const expected = await readFile(fixture(String(release) + ".class"));
      expect(expected.readUInt16BE(6)).toBe(
        (release === 17 ? 11 : release) + 44,
      );
      await extract(nested, entry, expected, release);
    }
    const inactiveEntry = await readFile(fixture("inactive.entry"), "utf8");
    const inactiveClass = await readFile(fixture("inactive.class"));
    expect(inactiveEntry).toBe("example/Version.class");
    expect(inactiveClass.equals(baseClass)).toBe(true);
    await extract(fixture("inactive.jar"), inactiveEntry, inactiveClass, 17);
  },
);
