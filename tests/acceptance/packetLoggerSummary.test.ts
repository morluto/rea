import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { readEvidenceBundle } from "../../src/application/EvidenceBundleFiles.js";
import { analysisViewResultSchema } from "../../src/domain/analysisView/analysisViewResult.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { packetLoggerSchema } from "../../src/domain/packetLogger/packetLogger.js";
import { bleWearablePacketLoggerFixture } from "../fixtures/packetLogger.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "recognizes a PacketLogger capture, summarizes it, and keeps complete Evidence on CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pklg-cli-");
    const output = join(root, "evidence.json");
    const capturePath = join(root, "bluetoothd-hci-latest.pklg");
    await writeFile(capturePath, bleWearablePacketLoggerFixture("big-endian"));

    const initial = await cli.run({
      arguments: ["inspect-artifact", capturePath, "--json"],
    });
    expect(initial.exitCode, initial.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(initial.json).normalized_result,
    );
    expect(inspection.subject.root_format).toBe("packetlogger");
    expect(inspection.next_probes).toContainEqual(
      expect.objectContaining({ operation: "inspect_packetlogger" }),
    );

    const summarized = await cli.run({
      arguments: [
        "inspect-packetlogger",
        "./bluetoothd-hci-latest.pklg",
        "--att-only",
        "--max-att-payload-bytes",
        "64",
        "--detail",
        "summary",
        "--evidence_output",
        output,
        "--json",
      ],
      cwd: root,
    });
    expect(summarized.exitCode, summarized.stderr).toBe(0);
    const summary = analysisViewResultSchema.parse(
      parseEvidence((summarized.json as { summary: unknown }).summary)
        .normalized_result,
    );
    expect(summary).toMatchObject({
      kind: "summary",
      parent_operation: "inspect_packetlogger",
      summary: {
        byte_order: "big-endian",
        page: { total: 9 },
        source_coverage: {
          status: "complete-within-scope",
          att_payloads: { extracted: 2, omitted_budget: 0, fragmented: 0 },
        },
      },
    });

    const saved = await readEvidenceBundle(output);
    if (!saved.ok) throw saved.error;
    const parent = saved.value.records.find(
      (record) => record.operation === "inspect_packetlogger",
    );
    expect(parent).toBeDefined();
    const capture = packetLoggerSchema.parse(parent!.normalized_result);
    expect(capture.records).toHaveLength(9);
    expect(capture.att_handle_activity).toHaveLength(2);
  },
);
