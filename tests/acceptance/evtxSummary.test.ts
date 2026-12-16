import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { readEvidenceBundle } from "../../src/application/EvidenceBundleFiles.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { analysisViewResultSchema } from "../../src/domain/analysisView/analysisViewResult.js";
import { evtxArchiveSchema } from "../../src/domain/evtxArchive/evtxArchive.js";
import { evtxChunkChecksum, evtxLog } from "../fixtures/evtxLog.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest.for(["complete-within-scope", "partial"] as const)(
  "publishes an EVTX summary and full parent Evidence with %s coverage",
  async (coverage, { cli }) => {
    const root = await createTestTempDirectory("rea-evtx-summary-");
    const bytes = evtxLog(3);
    const hasGap = coverage === "partial";
    if (hasGap) {
      const chunk = bytes.subarray(bytes.readUInt16LE(0x28));
      const firstRecordOffset = 0x200;
      const secondRecordOffset =
        firstRecordOffset + chunk.readUInt32LE(firstRecordOffset + 4);
      // Declare event 2 as the final record while leaving event 3 inside the
      // free-space boundary.
      chunk.writeBigUInt64LE(2n, 0x20);
      chunk.writeUInt32LE(secondRecordOffset, 0x2c);
      chunk.writeUInt32LE(evtxChunkChecksum(chunk), 0x7c);
    }
    const path = join(root, "input.evtx");
    const output = join(root, "evidence.json");
    await writeFile(path, bytes);
    const initial = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(initial.exitCode, initial.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(initial.json).normalized_result,
    );
    expect(inspection.subject.root_format).toBe("evtx");
    expect(inspection.next_probes).toContainEqual(
      expect.objectContaining({
        operation: "inspect_evtx_archive",
        authority: "artifact-bytes",
      }),
    );
    const result = await cli.run({
      arguments: [
        "inspect-evtx-archive",
        "./input.evtx",
        "--offset",
        "1",
        "--max-records",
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
    const summaryEvidence = parseEvidence(
      (result.json as { summary: unknown }).summary,
    );
    const summary = analysisViewResultSchema.parse(
      summaryEvidence.normalized_result,
    );
    const saved = await readEvidenceBundle(output);
    if (!saved.ok) throw saved.error;
    const parent = saved.value.records.find(
      (record) => record.operation === "inspect_evtx_archive",
    );
    expect(parent).toBeDefined();
    if (parent === undefined)
      throw new Error("Missing complete parent Evidence");
    const report = evtxArchiveSchema.parse(parent.normalized_result);
    expect(parent.caller_input_path).toBe("./input.evtx");
    expect(
      report.events.map((event) => [event.ordinal, event.event_record_id]),
    ).toEqual([[1, "2"]]);
    expect(report.page).toEqual({
      offset: 1,
      limit: 1,
      returned: 1,
      total: hasGap ? 2 : 3,
      next_offset: hasGap ? null : 2,
    });
    expect(report.source_coverage.status).toBe(coverage);
    expect(report.diagnostics.map(({ code }) => code)).toEqual(
      hasGap ? ["invalid-chunk"] : ["record-limit-reached"],
    );
    expect(report.chunks[0]?.last_event_record_id).toBe(hasGap ? null : "3");
    expect(summary).toMatchObject({
      kind: "summary",
      parent_evidence_id: parent.evidence_id,
      parent_digest: parent.evidence_id.slice(3),
      parent_operation: "inspect_evtx_archive",
      summary: {
        artifact: report.artifact,
        page: report.page,
        summary: report.summary,
        source_coverage: report.source_coverage,
      },
    });
    expect(summary.kind).toBe("summary");
    if (summary.kind === "summary")
      expect(summary.summary).not.toHaveProperty("events");
  },
);
