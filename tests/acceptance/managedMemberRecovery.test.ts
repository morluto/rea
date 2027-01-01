import { evidenceResult } from "../support/mcp/toolResult.js";
import { fileIdentity } from "../fixtures/evidenceSubject.js";
import { createHash } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { parseEvidence } from "../../src/domain/evidence.js";
import { managedMemberInspectionSchema } from "../../src/domain/managed/managedArtifact.js";
import { analysisViewResultSchema } from "../../src/domain/analysisView/analysisViewResult.js";
import { managedMemberSummaryViewResultSchema } from "../../src/domain/analysisView/summarySchemas/managedSummarySchemas.js";
import { buildManagedMemberCapacityFixture } from "../fixtures/managedMemberCapacity.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const expectDefaultMemberRecovery = (value: unknown) => {
  const report = managedMemberInspectionSchema.parse(value);
  expect(report.coverage).toMatchObject({
    state: "partial",
    issues: [
      {
        code: "resource-limit",
        scope: "metadata.representation",
        limit: {
          parameter: "max_metadata_representation_bytes",
          effective_value: 64 * 1024 * 1024,
        },
      },
    ],
  });
  expect(report.types).toHaveLength(3);
  expect(report.methods).toEqual([]);
  return report;
};

cliTest(
  "CLI and stdio MCP recover type discovery and preserve partial retained pages",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-managed-member-recovery-");
    const path = join(root, "large-method.dll");
    const bytes = buildManagedMemberCapacityFixture();
    await writeFile(path, bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const call = await cli.sharedMcpCall!();
    const output = await cli.run({
      arguments: ["inspect-managed-members", path, "--json"],
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const cliEvidence = parseEvidence(output.json);
    const response = await call("inspect_managed_members", {
      detail: "complete",
      path,
    });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    const mcpEvidence = parseEvidence(response.structuredContent);
    expect(mcpEvidence.normalized_result).toEqual(
      cliEvidence.normalized_result,
    );
    expect(fileIdentity(mcpEvidence.subject).sha256).toBe(sha256);
    expect(fileIdentity(cliEvidence.subject).sha256).toBe(sha256);
    const report = expectDefaultMemberRecovery(mcpEvidence.normalized_result);
    const empty = report.types.find((type) => type.method_list.count === 0);
    if (empty === undefined) throw new Error("Missing empty fixture type");
    const selectedCli = await cli.run({
      arguments: [
        "inspect-managed-members",
        path,
        "--type",
        empty.full_name,
        "--json",
      ],
    });
    expect(selectedCli.exitCode, selectedCli.stderr).toBe(0);
    const selected = await call("inspect_managed_members", {
      detail: "complete",
      path,
      type_names: [empty.full_name],
    });
    expect(selected.isError).not.toBe(true);
    const selectedEvidence = parseEvidence(selected.structuredContent);
    expect(selectedEvidence.normalized_result).toEqual(
      parseEvidence(selectedCli.json).normalized_result,
    );
    const selectedReport = managedMemberInspectionSchema.parse(
      selectedEvidence.normalized_result,
    );
    expect(selectedReport).toMatchObject({
      coverage: { state: "complete", issues: [] },
      selection: { type_names: [empty.full_name], unmatched_type_names: [] },
      types: [{ token: empty.token, full_name: empty.full_name }],
      methods: [],
    });

    const summaryReply = await call("inspect_managed_members", {
      path,
      detail: "summary",
    });
    expect(summaryReply.isError).not.toBe(true);
    const summary = managedMemberSummaryViewResultSchema.parse(
      parseEvidence(summaryReply.structuredContent).normalized_result,
    );
    expect(summary.summary).toMatchObject({
      coverage: { state: "partial" },
      reported_counts: {
        types: 3,
        methods: 0,
        exported_types: null,
        user_strings: null,
      },
    });
    await unlink(path);
    for (const collection of ["types", "methods"] as const) {
      const reply = await call("inspect_analysis_view", {
        source: {
          kind: "retained-evidence",
          evidence_id: summary.parent_evidence_id,
        },
        view: { kind: "managed-members", collection, offset: 0, limit: 10 },
      });
      const page = evidenceResult(reply, analysisViewResultSchema);
      if (page.kind !== "managed-members")
        throw new Error("Expected managed member page");
      expect(page.source_coverage.state).toBe("partial");
      expect(page.page.rows).toEqual(
        collection === "types" ? report.types : [],
      );
    }
    const unknown = await call("inspect_analysis_view", {
      source: {
        kind: "retained-evidence",
        evidence_id: summary.parent_evidence_id,
      },
      view: {
        kind: "managed-members",
        collection: "exported_types",
        offset: 0,
        limit: 10,
      },
    });
    expect(unknown.isError).toBe(true);
    expect(JSON.stringify(unknown)).toContain("did not examine exported_types");
  },
);
