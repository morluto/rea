import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { readEvidenceBundle } from "../../src/application/EvidenceBundleFiles.js";
import { analysisViewResultSchema } from "../../src/domain/analysisView/analysisViewResult.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import {
  NETTRACE_MAX_PROVIDERS,
  netTraceSchema,
} from "../../src/domain/netTrace/netTrace.js";
import {
  eventBlock,
  exceptionThrownPayload,
  exceptionThrownType,
  metadataBlock,
  traceStream,
} from "../fixtures/netTrace.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "recognizes a .NET trace, summarizes it and keeps the complete Evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nettrace-summary-");
    const output = join(root, "evidence.json");
    const busyProvider = "BusyProvider";
    const busyMetadataId = NETTRACE_MAX_PROVIDERS + 1;
    const bytes = traceStream([
      metadataBlock([
        ...Array.from({ length: NETTRACE_MAX_PROVIDERS }, (_, index) => ({
          id: index + 1,
          provider: `Provider${index}`,
          eventId: 1,
        })),
        { id: busyMetadataId, provider: busyProvider, eventId: 1 },
      ]),
      eventBlock([
        { metadataId: 1, sequence: 1 },
        { metadataId: busyMetadataId, sequence: 2 },
        { metadataId: busyMetadataId, sequence: 3 },
      ]),
    ]);
    await writeFile(join(root, "input.data"), bytes.subarray(0, -1));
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
    expect(trace.providers).toHaveLength(NETTRACE_MAX_PROVIDERS);
    expect(trace.providers[0]).toMatchObject({ name: busyProvider, events: 2 });
    expect(trace.summary.providers).toBe(NETTRACE_MAX_PROVIDERS + 1);
    expect(trace.diagnostics.map(({ code }) => code)).toEqual([
      "truncated-stream",
      "listing-limit-reached",
      "event-limit-reached",
    ]);
    expect(summary).toMatchObject({
      kind: "summary",
      parent_evidence_id: parent.evidence_id,
      summary: {
        artifact: trace.artifact,
        providers: expect.arrayContaining([
          expect.objectContaining({ name: busyProvider, events: 2 }),
        ]),
        page: { total: 3, next_offset: 2 },
        source_coverage: { status: "partial" },
      },
      unknowns: expect.arrayContaining([
        expect.stringContaining("truncated-stream"),
        `${NETTRACE_MAX_PROVIDERS - 20} listed providers with fewer events are in the parent Evidence.`,
      ]),
    });
  },
);

cliTest("decodes an opted-in runtime exception on the CLI", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-nettrace-exception-");
  const payload = exceptionThrownPayload();
  await writeFile(
    join(root, "app.nettrace"),
    traceStream([
      metadataBlock([exceptionThrownType]),
      eventBlock([{ sequence: 1, payload }]),
    ]),
  );
  const result = await cli.run({
    arguments: [
      "inspect-nettrace",
      "./app.nettrace",
      "--max-exception-payload-bytes",
      String(payload.length),
      "--json",
    ],
    cwd: root,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const trace = netTraceSchema.parse(
    parseEvidence(result.json).normalized_result,
  );
  expect(trace.events[0]?.exception_payload).toMatchObject({
    status: "decoded",
    exception_type: "System.InvalidOperationException",
    exception_message: "fixture café 🚦",
  });
});
