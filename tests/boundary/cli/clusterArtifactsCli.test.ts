import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { ARTIFACT_COMPARISON_EXAMPLE } from "../../../src/contracts/artifactComparisonExample.js";
import { createArtifactInspection } from "../../../src/domain/artifactInspection.js";
import { artifactFamilyClusteringResultSchema } from "../../../src/domain/artifactFamilyClustering.js";
import {
  createEvidence,
  evidenceSubjectTarget,
  parseEvidence,
  type Evidence,
} from "../../../src/domain/evidence.js";
import { parseEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { expectCliEvidence } from "../../support/cli/expectCliEvidence.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const memberDocument = (inventory: Evidence): Evidence =>
  createEvidence(
    evidenceSubjectTarget(inventory.subject)!,
    inventory.provider,
    {
      operation: "inspect_artifact",
      evidenceLinks: [inventory.evidence_id],
      parameters: {},
      result: createArtifactInspection(inventory),
      confidence: "observed",
      authority: "shipped-artifact",
    },
  );

cliTest(
  "publishes complete clustering Evidence and its source closure from caller-selected files",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-cluster-cli-");
    const paths = ["left.json", "right.json"].map((name) => join(root, name));
    const sources = [
      memberDocument(ARTIFACT_COMPARISON_EXAMPLE.left),
      memberDocument(ARTIFACT_COMPARISON_EXAMPLE.right),
    ];
    for (const [index, source] of sources.entries())
      await writeFile(paths[index]!, JSON.stringify(source));
    const output = join(root, "clustering.json");
    const run = await cli.run({
      arguments: [
        "cluster-artifacts",
        "--member",
        paths[0]!,
        "--member",
        paths[1]!,
        "--detail",
        "complete",
        "--evidence_output",
        output,
        "--json",
      ],
      environment: process.env,
    });
    expect(run.exitCode, run.stderr).toBe(0);
    const evidence = parseEvidence(run.json);
    const result = artifactFamilyClusteringResultSchema.parse(
      evidence.normalized_result,
    );
    expect(result.summary.members_examined).toBe(2);
    expect(result.coverage.members_examined).toBe(2);
    expect(evidence.parameters.members).toEqual(
      sources.map((source, index) => ({
        label: paths[index],
        evidence_id: source.evidence_id,
      })),
    );
    const bundle = parseEvidenceBundle(
      JSON.parse(await readFile(output, "utf8")),
    );
    expect(bundle.records.map((record) => record.evidence_id)).toEqual(
      expect.arrayContaining([
        evidence.evidence_id,
        ...sources.map((source) => source.evidence_id),
        ARTIFACT_COMPARISON_EXAMPLE.left.evidence_id,
        ARTIFACT_COMPARISON_EXAMPLE.right.evidence_id,
      ]),
    );
  },
);

cliTest(
  "reports an adjustable processing limit without changing the requested inputs",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-cluster-cli-limit-");
    const path = join(root, "member.json");
    await writeFile(path, JSON.stringify(ARTIFACT_COMPARISON_EXAMPLE.left));
    const args = [
      "cluster-artifacts",
      "--member",
      path,
      "--member",
      path,
      "--member",
      path,
      "--detail",
      "complete",
      "--json",
    ];
    const refused = await cli.run({
      arguments: [...args, "--max-members", "2"],
      environment: process.env,
    });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.json).toMatchObject({ code: "resource_constraint" });
    expect(JSON.stringify(refused.json)).toContain("--max-members");
    const admitted = await cli.run({
      arguments: [...args, "--max-members", "3"],
      environment: process.env,
    });
    expect(admitted.exitCode, admitted.stderr).toBe(0);
    expect(
      artifactFamilyClusteringResultSchema.parse(
        expectCliEvidence(admitted.json).normalized_result,
      ).summary.members_examined,
    ).toBe(3);
  },
);
