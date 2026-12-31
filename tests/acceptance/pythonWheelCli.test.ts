import { createHash } from "node:crypto";
import { truncate, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { ANALYSIS_VIEW_TOOL_CONTRACTS } from "../../src/contracts/analysisViewToolContracts.js";
import { PYTHON_WHEEL_TOOL_CONTRACTS } from "../../src/contracts/python/pythonWheelToolContracts.js";
import { SESSION_TOOL_CONTRACTS } from "../../src/contracts/sessionToolContracts.js";
import { pythonWheelSummaryViewResultSchema } from "../../src/domain/analysisView/summarySchemas/pythonWheelSummarySchema.js";
import { parseEvidenceBundle } from "../../src/domain/evidenceBundle.js";
import { pythonWheelSchema } from "../../src/domain/python/wheel.js";
import {
  PYTHON_WHEEL_FIXTURE_DIST_INFO as DIST_INFO,
  PYTHON_WHEEL_FIXTURE_NAME,
  pythonWheelFixture,
  pythonWheelRecordHash,
} from "../../src/python/PythonWheel.fixture.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

// distinct-adapter: CLI checks flags and exit codes. MCP checks advertised hints and budgeted Evidence delivery.
const wheelContract = contractNamed(
  PYTHON_WHEEL_TOOL_CONTRACTS,
  "inspect_python_wheel",
);
const analysisViewContract = contractNamed(
  ANALYSIS_VIEW_TOOL_CONTRACTS,
  "inspect_analysis_view",
);
const completeWheelEvidenceSchema = wheelContract.outputSchema.safeExtend({
  normalized_result: pythonWheelSchema,
});

cliTest(
  "reports metadata and RECORD disagreement identically through CLI, MCP and retained views",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-wheel-cli-");
    const path = join(root, PYTHON_WHEEL_FIXTURE_NAME);
    const shipped = new TextEncoder().encode("def main():\n    return 0\n");
    const bytes = await pythonWheelFixture({
      members: {
        "demo_pkg/cli.py": "def main():\n    return 1\n",
        ".//orphan/added.py": "pass\n",
      },
      editRecord: (rows) => [
        ...rows.flatMap((row) =>
          row[0] === "demo_pkg/cli.py"
            ? [[row[0], pythonWheelRecordHash(shipped), row[2]] as const]
            : row[0] === ".//orphan/added.py"
              ? []
              : [row],
        ),
        ["demo_pkg/removed.py", pythonWheelRecordHash(shipped), "25"],
      ],
    });
    await writeFile(path, bytes);
    const artifact = {
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const output = await cli.run({
      arguments: ["inspect-python-wheel", path, "--json"],
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const cliEvidence = completeWheelEvidenceSchema.parse(output.json);
    expect(cliEvidence).toMatchObject({
      confidence: "observed",
      subject: { local_path: path, identity: { format: "file" } },
      normalized_result: {
        artifact: { ...artifact, bytes: bytes.length },
        filename: {
          distribution: "demo_pkg",
          version: "1.2.3",
          python_tags: ["cp312"],
          abi_tags: ["cp312"],
          platform_tags: ["manylinux_2_17_x86_64"],
        },
        dist_info: DIST_INFO,
        metadata: {
          name: "demo-pkg",
          version: "1.2.3",
          requires_python: ">=3.9",
          requires_dist: ["requests>=2.0", 'rich; extra == "cli"'],
        },
        wheel: {
          root_is_purelib: false,
          tags: ["cp312-cp312-manylinux_2_17_x86_64"],
        },
        entry_points: [
          {
            group: "console_scripts",
            name: "demo",
            value: "demo_pkg.cli:main",
          },
          { group: "demo.plugins", name: "extra" },
        ],
        record: { rows: 8, rows_without_member: ["demo_pkg/removed.py"] },
        record_states: {
          verified: 5,
          hash_mismatch: 1,
          not_listed: 1,
          no_hash: 1,
          not_verified: 0,
        },
        top_level: ["demo_pkg"],
        coverage: { status: "complete", entries: 8 },
      },
    });
    const states = Object.fromEntries(
      cliEvidence.normalized_result.contents.map((member) => [
        member.path,
        member.record,
      ]),
    );
    expect(states).toMatchObject({
      "demo_pkg/cli.py": "hash-mismatch",
      "demo_pkg/__init__.py": "verified",
      [`${DIST_INFO}/RECORD`]: "no-hash",
    });
    expect(cliEvidence.normalized_result.contents).toContainEqual(
      expect.objectContaining({
        name: ".//orphan/added.py",
        path: "/orphan/added.py",
        role: "python-source",
        record: "not-listed",
      }),
    );

    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const response = await call("inspect_python_wheel", { path });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    const evidence = completeWheelEvidenceSchema.parse(
      response.structuredContent,
    );
    expect(evidence.normalized_result).toEqual(cliEvidence.normalized_result);

    await unlink(path);
    const view = await call("inspect_analysis_view", {
      source: { kind: "retained-evidence", evidence_id: evidence.evidence_id },
      view: { kind: "summary" },
    });
    expect(view.isError, JSON.stringify(view)).not.toBe(true);
    const summary = pythonWheelSummaryViewResultSchema.parse(
      analysisViewContract.outputSchema.parse(view.structuredContent)
        .normalized_result,
    );
    expect(summary).toMatchObject({
      parent_evidence_id: evidence.evidence_id,
      artifact,
      summary: {
        name: "demo-pkg",
        top_level: ["demo_pkg"],
        record_states: { verified: 5, hash_mismatch: 1, not_listed: 1 },
        record_rows_without_member_count: 1,
        native_extension_count: 1,
        content_count: 8,
      },
    });
    const retained = await call("get_evidence_bundle", { detail: "complete" });
    expect(retained.isError, JSON.stringify(retained)).not.toBe(true);
    const bundle = parseEvidenceBundle(
      contractNamed(
        SESSION_TOOL_CONTRACTS,
        "get_evidence_bundle",
      ).outputSchema.parse(retained.structuredContent).result,
    );
    expect(
      bundle.records.find(
        ({ evidence_id }) => evidence_id === evidence.evidence_id,
      ),
    ).toEqual(evidence);
  },
);

cliTest(
  "keeps the selected max_verified_bytes in Evidence and reports the members it left unhashed",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-wheel-verify-budget-");
    const path = join(root, PYTHON_WHEEL_FIXTURE_NAME);
    await writeFile(path, await pythonWheelFixture());
    const output = await cli.run({
      arguments: [
        "inspect-python-wheel",
        path,
        "--json",
        "--max-verified-bytes",
        "0",
      ],
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const evidence = completeWheelEvidenceSchema.parse(output.json);
    expect(evidence.parameters).toMatchObject({ max_verified_bytes: 0 });
    expect(evidence.normalized_result).toMatchObject({
      record_states: { verified: 0, not_verified: 6, no_hash: 1 },
      coverage: { status: "partial", verified_bytes: 0 },
    });
    expect(evidence.normalized_result.limitations).toContain(
      "max_verified_bytes is 0, so no member was hashed against RECORD.",
    );
  },
);

cliTest(
  "names max_entries and its range when a wheel has more members",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-wheel-entry-budget-");
    const path = join(root, PYTHON_WHEEL_FIXTURE_NAME);
    const bytes = Buffer.from(await pythonWheelFixture());
    await writeFile(path, bytes);
    const declared = bytes.readUInt16LE(
      bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 10,
    );
    expect(declared).toBeGreaterThan(2);
    const command = ["inspect-python-wheel", path, "--json"];
    const refused = await cli.run({
      arguments: [...command, "--max-entries", "1"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reported_limits: {
          boundary: "max_entries",
          maximum: 1,
          required: declared,
        },
        limit: {
          control_kind: "parameter",
          parameter: "max_entries",
          effective_value: 1,
          unit: "count",
          minimum: 1,
          maximum: 65_536,
          default_value: 4096,
          required_value: declared,
          applies_at: "next_call",
        },
      },
    });
    const admitted = await cli.run({
      arguments: [...command, "--max-entries", String(declared)],
    });
    expect(admitted.exitCode, admitted.stderr).toBe(0);
  },
);

cliTest(
  "refuses a wheel above the default max_file_bytes through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-wheel-file-budget-");
    const path = join(root, PYTHON_WHEEL_FIXTURE_NAME);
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
      arguments: ["inspect-python-wheel", path, "--json"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject(expected);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const reply = await call("inspect_python_wheel", { path });
    expect(parseMcpToolError(reply).error).toMatchObject(expected);
  },
);

cliTest(
  "omits an unfinished final RECORD row without losing earlier quoted rows",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-wheel-record-csv-");
    const path = join(root, PYTHON_WHEEL_FIXTURE_NAME);
    const dataPath = "demo_pkg/data, notes.txt";
    const data = new TextEncoder().encode("notes");
    const recordPath = `${DIST_INFO}/RECORD`;
    const prefix = `"${dataPath}",${pythonWheelRecordHash(data)},5\r\n`;
    for (const closingQuote of ['"', ""]) {
      await writeFile(
        path,
        await pythonWheelFixture({
          members: { [dataPath]: data },
          record: `${prefix}${recordPath},,"${closingQuote}`,
        }),
      );
      const output = await cli.run({
        arguments: ["inspect-python-wheel", path, "--json"],
      });
      expect(output.exitCode, output.stderr).toBe(0);
      const report = completeWheelEvidenceSchema.parse(
        output.json,
      ).normalized_result;
      expect(report.record?.rows).toBe(closingQuote ? 2 : 1);
      expect(report.contents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: dataPath, record: "verified" }),
          expect.objectContaining({
            path: recordPath,
            record: closingQuote ? "no-hash" : "not-listed",
          }),
        ]),
      );
      expect(
        report.limitations.some((line) => line.includes("RECORD row(s)")),
      ).toBe(closingQuote === "");
    }
  },
);

cliTest("refuses a non-ZIP file through the public CLI", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-wheel-cli-invalid-");
  const path = join(root, PYTHON_WHEEL_FIXTURE_NAME);
  await writeFile(path, "not a zip");
  const result = await cli.run({
    arguments: ["inspect-python-wheel", path, "--json"],
  });
  expect(result.exitCode, result.stderr).toBe(1);
  expect(result.json).toMatchObject({
    code: "unsupported_target",
    category: "unsupported_target",
    details: {
      operation: "inspect_python_wheel",
      failure_kind: "unrecognized",
      reason: expect.stringContaining("not a ZIP"),
    },
  });
});
