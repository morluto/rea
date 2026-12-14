import { createHash } from "node:crypto";
import { truncate, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import {
  ANDROID_BUGREPORT_FIXTURE_REPORT as REPORT,
  ANDROID_BUGREPORT_FIXTURE_TEXT as TEXT,
  androidBugreportFixture,
} from "../../src/android/AndroidBugreport.fixture.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { ANALYSIS_VIEW_TOOL_CONTRACTS } from "../../src/contracts/analysisViewToolContracts.js";
import { ANDROID_BUGREPORT_TOOL_CONTRACTS } from "../../src/contracts/android/androidBugreportToolContracts.js";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { androidBugreportSummaryViewResultSchema } from "../../src/domain/analysisView/summarySchemas/androidBugreportSummarySchema.js";
import { androidBugreportSchema } from "../../src/domain/android/bugreport.js";
import { parseEvidenceBundle } from "../../src/domain/evidenceBundle.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const bugreportContract = contractNamed(
  ANDROID_BUGREPORT_TOOL_CONTRACTS,
  "inspect_android_bugreport",
);
const analysisViewContract = contractNamed(
  ANALYSIS_VIEW_TOOL_CONTRACTS,
  "inspect_analysis_view",
);
const completeEvidenceSchema = bugreportContract.outputSchema.safeExtend({
  normalized_result: androidBugreportSchema,
});

cliTest(
  "indexes a bugreport identically through CLI, MCP and retained views",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-bugreport-cli-");
    const path = join(root, "bugreport.zip");
    const bytes = await androidBugreportFixture({ deflate: true });
    await writeFile(path, bytes);
    const artifact = {
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const output = await cli.run({
      arguments: ["inspect-android-bugreport", path, "--json"],
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const cliEvidence = completeEvidenceSchema.parse(output.json);
    expect(cliEvidence).toMatchObject({
      confidence: "observed",
      subject: { local_path: path, identity: { format: "file" } },
      normalized_result: {
        artifact: { ...artifact, bytes: bytes.length },
        format_version: "2.0",
        main_report: {
          path: REPORT,
          bytes: Buffer.byteLength(TEXT),
          selected_by: "main-entry",
        },
        header: {
          dumpstate_time: "2026-01-02 03:04:05",
          build: "BUILD.1",
          sdk_version: "36",
          format_version: "2.0",
        },
        unmatched_durations: [{ title: "DUMPSYS CRITICAL PROTO" }],
        coverage: { status: "complete", entries: 9 },
      },
    });
    const result = cliEvidence.normalized_result;
    // Each section's range addresses its own heading in the report text.
    const text = Buffer.from(TEXT);
    for (const section of result.sections)
      expect(
        text
          .subarray(
            section.byte_offset,
            section.byte_offset + section.byte_length,
          )
          .toString()
          .startsWith(`------ ${section.title}`),
      ).toBe(true);
    expect(
      result.services.map(({ name, priority, section }) => [
        name,
        priority,
        result.sections[section ?? -1]?.title,
      ]),
    ).toEqual([
      ["SurfaceFlinger", "CRITICAL", "DUMPSYS CRITICAL"],
      ["activity", "CRITICAL", "DUMPSYS CRITICAL"],
      ["activity", null, "DUMPSYS"],
    ]);

    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const response = await call("inspect_android_bugreport", { path });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    const evidence = completeEvidenceSchema.parse(response.structuredContent);
    expect(evidence.normalized_result).toEqual(cliEvidence.normalized_result);

    // The retained summary answers without the archive.
    await unlink(path);
    const view = await call("inspect_analysis_view", {
      source: { kind: "retained-evidence", evidence_id: evidence.evidence_id },
      view: { kind: "summary" },
    });
    expect(view.isError, JSON.stringify(view)).not.toBe(true);
    const summary = androidBugreportSummaryViewResultSchema.parse(
      analysisViewContract.outputSchema.parse(view.structuredContent)
        .normalized_result,
    );
    expect(summary).toMatchObject({
      parent_evidence_id: evidence.evidence_id,
      artifact,
      summary: {
        header: { build: "BUILD.1" },
        section_count: 4,
        service_count: 3,
        tombstone_count: 2,
        anr_trace_count: 1,
        slowest_sections: [
          { title: "DUMPSYS CRITICAL", duration_seconds: 2.434 },
          { title: "DUMPSYS", duration_seconds: 1.5 },
          { title: "SYSTEM LOG", duration_seconds: 0.326 },
          { title: "BLOCKED PROCESS WAIT-CHANNELS", duration_seconds: 0.004 },
        ],
        timed_sections_omitted: 0,
      },
    });
    const retained = await call("get_evidence_bundle", { detail: "complete" });
    expect(retained.isError, JSON.stringify(retained)).not.toBe(true);
    const bundle = parseEvidenceBundle(
      toolContract("get_evidence_bundle").outputSchema.parse(
        retained.structuredContent,
      ).result,
    );
    expect(
      bundle.records.find(
        ({ evidence_id }) => evidence_id === evidence.evidence_id,
      ),
    ).toEqual(evidence);
  },
);

cliTest(
  "reports the main report under the same logical_path the artifact inventory gives it",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-bugreport-inventory-path-");
    const path = join(root, "bugreport.zip");
    // A decomposed e-acute and a leading ./ in the stored member name.
    const stored = "./bugreport-cafe\u0301.txt";
    await writeFile(
      path,
      await androidBugreportFixture({
        members: {
          [REPORT]: null,
          [stored]: TEXT,
          "main_entry.txt": "bugreport-cafe\u0301.txt\n",
        },
      }),
    );
    const indexed = await cli.run({
      arguments: ["inspect-android-bugreport", path, "--json"],
    });
    expect(indexed.exitCode, indexed.stderr).toBe(0);
    const report = completeEvidenceSchema.parse(indexed.json).normalized_result
      .main_report;
    expect(report).toMatchObject({ name: stored, selected_by: "main-entry" });
    const inventory = await cli.run({
      arguments: ["inspect-artifact", path, "--json", "--detail", "complete"],
    });
    expect(inventory.exitCode, inventory.stderr).toBe(0);
    const logicalPaths: string[] = [];
    const collect = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (typeof value === "object" && value !== null) {
        const record = value as Record<string, unknown>;
        if (
          typeof record.occurrence_id === "string" &&
          typeof record.logical_path === "string"
        )
          logicalPaths.push(record.logical_path);
        Object.values(record).forEach(collect);
      }
    };
    collect(inventory.json);
    // The documented lookup: an inventory entry whose logical_path is the path.
    expect(logicalPaths).toContain(report?.path);
    expect(report?.path).toBe("bugreport-caf\u00e9.txt");
  },
);

cliTest(
  "names max_records and its range when the report has more sections and service dumps",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-bugreport-record-budget-");
    const path = join(root, "bugreport.zip");
    await writeFile(path, await androidBugreportFixture());
    const command = ["inspect-android-bugreport", path, "--json"];
    const refused = await cli.run({
      arguments: [...command, "--max-records", "3"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_records",
          effective_value: 3,
          unit: "count",
          minimum: 1,
          maximum: 262_144,
          default_value: 16_384,
          applies_at: "next_call",
        },
      },
    });
    // The fixture holds four sections, three service dumps and one unmatched duration.
    const admitted = await cli.run({
      arguments: [...command, "--max-records", "8"],
    });
    expect(admitted.exitCode, admitted.stderr).toBe(0);
    expect(
      completeEvidenceSchema.parse(admitted.json).parameters,
    ).toMatchObject({ max_records: 8 });
  },
);

cliTest(
  "refuses a bugreport above the default max_file_bytes through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-bugreport-file-budget-");
    const path = join(root, "bugreport.zip");
    const defaultBytes = 256 * 1024 * 1024;
    await writeFile(path, "");
    // Sparse: the size check refuses before any byte is read.
    await truncate(path, defaultBytes + 1);
    const expected = {
      code: "resource_constraint",
      retryable: false,
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_file_bytes",
          effective_value: defaultBytes,
          default_value: defaultBytes,
        },
      },
    };
    const refused = await cli.run({
      arguments: ["inspect-android-bugreport", path, "--json"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject(expected);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const reply = await call("inspect_android_bugreport", { path });
    expect(parseMcpToolError(reply).error).toMatchObject(expected);
  },
);

cliTest(
  "refuses a standalone dumpstate text file as not a ZIP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-bugreport-cli-invalid-");
    const path = join(root, "bugreport.txt");
    await writeFile(path, TEXT);
    const result = await cli.run({
      arguments: ["inspect-android-bugreport", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      details: {
        operation: "inspect_android_bugreport",
        // Bytes of another format are unrecognized, not a damaged archive.
        failure_kind: "unrecognized",
        reason: expect.stringContaining("not a ZIP"),
      },
    });
  },
);
