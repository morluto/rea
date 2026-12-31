import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect } from "vitest";

import {
  artifactComparisonResultSchema,
  type ArtifactComparisonResult,
} from "../../../src/domain/artifactComparison.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { parseEvidence, type Evidence } from "../../../src/domain/evidence.js";
import { parseEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeFixtureFiles } from "../../support/workspace/writeFixtureFiles.js";
import { expectCliEvidence } from "../../support/cli/expectCliEvidence.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const executable = (marker: number) =>
  Buffer.from([0x4d, 0x5a, 0x90, 0x00, marker, 0x00, 0x00, 0x00]);
const spirv = (marker: number) =>
  Buffer.from([0x03, 0x02, 0x23, 0x07, 0x00, 0x00, 0x01, marker]);

const BUILD_A: Readonly<Record<string, Buffer>> = {
  "game.exe": executable(1),
  "tool.exe": executable(2),
  "shaders/a.spv": spirv(1),
  "shaders/b.spv": spirv(2),
  "shaders/c.spv": spirv(3),
  "shaders/d.spv": spirv(4),
  "shaders/e.dxbc": Buffer.from("DXBC\u0000\u0001synthetic"),
};
const BUILD_B: Readonly<Record<string, Buffer>> = {
  ...Object.fromEntries(
    Object.entries(BUILD_A).filter(([path]) => path !== "tool.exe"),
  ),
  "editor.exe": executable(3),
  "shaders/b.spv": spirv(0xff),
  "data.pak": Buffer.from("synthetic data pack"),
};

const writeZip = async (
  path: string,
  files: Readonly<Record<string, Buffer>>,
): Promise<void> => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("shaders/", undefined, { directory: true });
  for (const [name, bytes] of Object.entries(files))
    await writer.add(name, new Uint8ArrayReader(bytes));
  await writeFile(path, await writer.close());
};

const classifications = (result: ArtifactComparisonResult) =>
  Object.fromEntries(
    result.changes.map(({ logical_path, classification }) => [
      logical_path,
      classification,
    ]),
  );

const EXPECTED_CHANGES = {
  ".": "changed",
  "data.pak": "added",
  "editor.exe": "added",
  shaders: "changed",
  "shaders/b.spv": "changed",
  "tool.exe": "removed",
};

const builds = async (prefix: string) => {
  const root = await createTestTempDirectory(prefix);
  const left = join(root, "buildA");
  const right = join(root, "buildB");
  await writeFixtureFiles(left, BUILD_A);
  await writeFixtureFiles(right, BUILD_B);
  return { root, left, right };
};

cliTest(
  "inspects and compares two build-output directories through the CLI",
  async ({ cli }) => {
    const { root, left } = await builds("rea-directory-compare-cli-");

    const inspected = await cli.run({
      arguments: ["inspect-artifact", left, "--json"],
    });
    expect(inspected.exitCode, inspected.stderr).toBe(0);
    const evidence = parseEvidence(inspected.json);
    const inspection = artifactInspectionResultSchema.parse(
      evidence.normalized_result,
    );
    expect(evidence.subject).toEqual({
      identity: {
        kind: "directory",
        algorithm: "rea-directory-tree",
        version: 1,
        sha256: inspection.subject.root_sha256,
      },
      name: "buildA",
      local_path: left,
    });
    expect(inspection.subject.root_format).toBe("directory");

    const bundlePath = join(root, "comparison-bundle.json");
    const compared = await cli.run({
      arguments: [
        "compare-artifacts",
        JSON.stringify({
          left: { kind: "path", path: "buildA" },
          right: { kind: "path", path: "buildB" },
        }),
        "--evidence_output",
        bundlePath,
        "--json",
      ],
      cwd: root,
    });
    expect(compared.exitCode, compared.stderr).toBe(0);
    const comparedEvidence = parseEvidence(compared.json);
    const comparison = artifactComparisonResultSchema.parse(
      comparedEvidence.normalized_result,
    );
    expect(comparison.status).toBe("changed");
    expect(classifications(comparison)).toEqual(EXPECTED_CHANGES);
    for (const logical_path of ["shaders", "shaders/b.spv"])
      expect(comparison.changes).toContainEqual(
        expect.objectContaining({
          logical_path,
          classification: "changed",
          dimensions: ["content"],
        }),
      );
    expect(comparison.summary).toMatchObject({
      added: 2,
      removed: 1,
      changed: 3,
      unknown: 0,
    });
    const publishedBundle = parseEvidenceBundle(
      JSON.parse(await readFile(bundlePath, "utf8")),
    );
    const bundledIds = new Set(
      publishedBundle.records.map(({ evidence_id }) => evidence_id),
    );
    expect(bundledIds.has(comparedEvidence.evidence_id)).toBe(true);
    for (const sourceId of comparedEvidence.evidence_links)
      expect(bundledIds.has(sourceId)).toBe(true);

    await writeZip(join(root, "buildA.zip"), BUILD_A);
    await writeZip(join(root, "buildB.zip"), BUILD_B);
    const zipped = await cli.run({
      arguments: [
        "compare-artifacts",
        JSON.stringify({
          left: { kind: "path", path: "buildA.zip" },
          right: { kind: "path", path: "buildB.zip" },
        }),
        "--json",
      ],
      cwd: root,
    });
    expect(zipped.exitCode, zipped.stderr).toBe(0);
    const zippedComparison = artifactComparisonResultSchema.parse(
      expectCliEvidence(zipped.json).normalized_result,
    );
    expect(classifications(zippedComparison)).toEqual(
      classifications(comparison),
    );
  },
);

cliTest(
  "saves a canonical bundle when comparing inspect_artifact Evidence from bundles and standalone records",
  async ({ cli }) => {
    const { root, left, right } = await builds(
      "rea-directory-compare-inspection-bundle-",
    );
    const leftBundlePath = join(root, "left-inspection-bundle.json");
    const leftInspected = await cli.run({
      arguments: [
        "inspect-artifact",
        left,
        "--evidence_output",
        leftBundlePath,
        "--json",
      ],
    });
    expect(leftInspected.exitCode, leftInspected.stderr).toBe(0);
    const leftInspection = parseEvidence(leftInspected.json);
    expect(leftInspection.operation).toBe("inspect_artifact");
    expect(leftInspection.evidence_links.length).toBeGreaterThan(0);

    const rightRecordPath = join(root, "right-inspection.json");
    const rightInspected = await cli.run({
      arguments: ["inspect-artifact", right, "--json"],
    });
    expect(rightInspected.exitCode, rightInspected.stderr).toBe(0);
    const rightInspection = parseEvidence(rightInspected.json);
    expect(rightInspection.operation).toBe("inspect_artifact");
    expect(rightInspection.evidence_links.length).toBeGreaterThan(0);
    await writeFile(rightRecordPath, JSON.stringify(rightInspection));

    const outputBundlePath = join(root, "inspection-comparison-bundle.json");
    const compared = await cli.run({
      arguments: [
        "compare-artifacts",
        JSON.stringify({
          left: {
            kind: "evidence-file",
            path: "left-inspection-bundle.json",
            evidence_id: leftInspection.evidence_id,
          },
          right: {
            kind: "evidence-file",
            path: "right-inspection.json",
          },
        }),
        "--evidence_output",
        outputBundlePath,
        "--json",
      ],
      cwd: root,
    });
    expect(compared.exitCode, compared.stderr).toBe(0);
    const comparedEvidence = parseEvidence(compared.json);
    const comparison = artifactComparisonResultSchema.parse(
      comparedEvidence.normalized_result,
    );
    expect(classifications(comparison)).toEqual(EXPECTED_CHANGES);

    const publishedBundle = parseEvidenceBundle(
      JSON.parse(await readFile(outputBundlePath, "utf8")),
    );
    const bundledIds = new Set(
      publishedBundle.records.map(({ evidence_id }) => evidence_id),
    );
    expect(bundledIds.has(comparedEvidence.evidence_id)).toBe(true);
    for (const source of [leftInspection, rightInspection]) {
      expect(bundledIds.has(source.evidence_id)).toBe(true);
      for (const linkedId of source.evidence_links)
        expect(bundledIds.has(linkedId)).toBe(true);
    }
  },
);

cliTest(
  "inspects a directory and compares directory paths through MCP without opening a target",
  async ({ cli }) => {
    const { left, right } = await builds("rea-directory-compare-mcp-");
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "session,artifact",
      REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
      REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact",
    });
    const inspect = async (path: string): Promise<Evidence> => {
      const result = await call("inspect_artifact", {
        path,
        detail: "complete",
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      return parseEvidence(result.structuredContent);
    };
    const [one, two] = [await inspect(left), await inspect(right)];
    expect(one.subject.identity).toMatchObject({
      kind: "directory",
      algorithm: "rea-directory-tree",
      version: 1,
    });
    expect(one.subject.identity).not.toEqual(two.subject.identity);

    const fromCli = await cli.run({
      arguments: ["inspect-artifact", left, "--json"],
    });
    expect(parseEvidence(fromCli.json).subject.identity).toEqual(
      one.subject.identity,
    );

    const byPath = await call("compare_artifacts", {
      left: { kind: "path", path: left },
      right: { kind: "path", path: right },
    });
    expect(byPath.isError, JSON.stringify(byPath)).not.toBe(true);
    const pathComparison = artifactComparisonResultSchema.parse(
      parseEvidence(byPath.structuredContent).normalized_result,
    );
    expect(classifications(pathComparison)).toEqual(EXPECTED_CHANGES);

    const byEvidence = await call("compare_artifacts", {
      left: { kind: "retained-evidence", evidence_id: one.evidence_id },
      right: { kind: "retained-evidence", evidence_id: two.evidence_id },
    });
    expect(byEvidence.isError, JSON.stringify(byEvidence)).not.toBe(true);
    const withoutCitations = ({
      changes,
      ...rest
    }: ArtifactComparisonResult) => ({
      ...rest,
      changes: changes.map(({ evidence_links: _links, ...change }) => change),
    });
    expect(
      withoutCitations(
        artifactComparisonResultSchema.parse(
          parseEvidence(byEvidence.structuredContent).normalized_result,
        ),
      ),
    ).toEqual(withoutCitations(pathComparison));
  },
);

cliTest(
  "exports artifact comparison changes as JSON Lines with source metadata",
  async ({ cli }) => {
    const { left, right } = await builds("rea-compare-jsonl-");
    const compare = (a: string, b: string) => [
      "compare-artifacts",
      JSON.stringify({
        left: { kind: "path", path: a },
        right: { kind: "path", path: b },
      }),
    ];
    const args = compare(left, right);
    const json = await cli.run({ arguments: [...args, "--json"] });
    expect(json.exitCode, json.stderr).toBe(0);
    const evidence = expectCliEvidence(json.json);
    const comparison = artifactComparisonResultSchema.parse(
      evidence.normalized_result,
    );
    expect(classifications(comparison)).toEqual(EXPECTED_CHANGES);

    const lines = async (arguments_: string[]) => {
      const result = await cli.run({ arguments: arguments_ });
      expect(result.exitCode, result.stdout).toBe(0);
      return result.stdout
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
    };
    const records = await lines([...args, "--format", "jsonl"]);
    expect(records.slice(0, -1)).toEqual(comparison.changes);
    expect(records.at(-1)).toMatchObject({
      $rea: "jsonl/v1",
      type: "metadata",
      records: {
        path: ["normalized_result", "changes"],
        emitted: comparison.changes.length,
        source: comparison.changes.length,
      },
      context: {
        evidence_id: evidence.evidence_id,
        evidence_links: evidence.evidence_links,
        normalized_result: { status: "changed", summary: comparison.summary },
      },
    });
    expect(records.at(-1)?.context.normalized_result).not.toHaveProperty(
      "changes",
    );

    const filter = "normalized_result.changes[0,1]";
    const filtered = await lines([
      ...args,
      "--format",
      "jsonl",
      "--full-output",
      "--filter-output",
      filter,
    ]);
    expect(filtered.slice(0, -1)).toEqual(comparison.changes.slice(0, 1));
    expect(filtered[1]).toMatchObject({
      type: "metadata",
      records: {
        path: ["data", "normalized_result", "changes"],
        emitted: 1,
        source: comparison.changes.length,
        filter,
      },
      context: {
        ok: true,
        data: { evidence_id: evidence.evidence_id },
      },
    });
    expect(filtered[1]?.context.data.normalized_result).not.toHaveProperty(
      "changes",
    );

    const unchanged = await lines([
      ...compare(left, left),
      "--format",
      "jsonl",
    ]);
    expect(unchanged).toHaveLength(1);
    expect(unchanged[0]).toMatchObject({
      type: "metadata",
      records: {
        path: ["normalized_result", "changes"],
        emitted: 0,
        source: 0,
      },
      context: { normalized_result: { status: "unchanged" } },
    });
  },
);
