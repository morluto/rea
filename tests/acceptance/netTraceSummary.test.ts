import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { readEvidenceBundle } from "../../src/application/EvidenceBundleFiles.js";
import { analysisViewResultSchema } from "../../src/domain/analysisView/analysisViewResult.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { netTraceSchema } from "../../src/domain/netTrace/netTrace.js";
import { netTrace } from "../fixtures/netTrace.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "recognizes a .NET trace, summarizes it and keeps the complete Evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nettrace-summary-");
    const output = join(root, "evidence.json");
    await writeFile(join(root, "input.data"), netTrace(3).subarray(0, -1));
    const initial = await cli.run({
      arguments: ["inspect-artifact", join(root, "input.data"), "--json"],
    });
    expect(initial.exitCode, initial.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(initial.json).normalized_result,
    );
    expect(inspection.subject.root_format).toBe("nettrace");
    expect(inspection.next_probes).toContainEqual(
      expect.objectContaining({ operation: "inspect_nettrace" }),
    );
    const result = await cli.run({
      arguments: [
        "inspect-nettrace",
        "./input.data",
        "--offset",
        "1",
        "--max-events",
        "1",
        "--detail",
        "summary",
        "--evidence_output",
        output,
        "--json",
      ],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const summary = analysisViewResultSchema.parse(
      parseEvidence((result.json as { summary: unknown }).summary)
        .normalized_result,
    );
    const saved = await readEvidenceBundle(output);
    if (!saved.ok) throw saved.error;
    const parent = saved.value.records.find(
      (record) => record.operation === "inspect_nettrace",
    );
    if (parent === undefined)
      throw new Error("Missing complete parent Evidence");
    const trace = netTraceSchema.parse(parent.normalized_result);
    expect(trace.events.map(({ ordinal }) => ordinal)).toEqual([1]);
    expect(trace.diagnostics.map(({ code }) => code)).toEqual([
      "truncated-stream",
      "event-limit-reached",
    ]);
    expect(summary).toMatchObject({
      kind: "summary",
      parent_evidence_id: parent.evidence_id,
      summary: {
        artifact: trace.artifact,
        page: { total: 3, next_offset: 2 },
        source_coverage: { status: "partial" },
      },
      unknowns: expect.arrayContaining([
        expect.stringContaining("truncated-stream"),
      ]),
    });
  },
);
