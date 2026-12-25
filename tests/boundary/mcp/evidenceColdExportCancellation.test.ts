import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readEvidenceBundle } from "../../../src/application/EvidenceBundleFiles.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import * as evidenceModule from "../../../src/domain/evidence.js";
import { createEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("stops SDK export during a cold bundle scan and rebuilds the snapshot on retry", async () => {
  const root = await createTestTempDirectory("rea-mcp-export-snapshot-cancel-");
  const path = join(root, "bundle.json");
  const records = Array.from({ length: 768 }, (_, index) =>
    evidenceModule.createEvidence(
      {
        path: "/fixtures/example.macho",
        format: "mach-o",
        sha256: "a".repeat(64),
      },
      {
        id: "fixture",
        name: index % 2 === 0 ? "Fixture \uE000" : "Fixture 😀",
        version: String(index),
      },
      {
        operation: "fixture_observation",
        parameters: {},
        result: { index },
      },
    ),
  );
  const orderedIds = records.map(({ evidence_id }) => evidence_id).sort();
  const expected = createEvidenceBundle(records);
  const early = orderedIds[0]!;
  const late = orderedIds.at(-1)!;
  const session = createTestBinarySession(() => {
    throw new Error("Evidence export must not start a binary provider");
  });
  for (const record of records)
    expect(session.recordEvidence(record).ok).toBe(true);
  const { client } = await createApplicationMcpHarness({
    session,
    schemaValidator: createMcpSchemaValidation(),
  });
  const controller = new AbortController();
  const readTarget = evidenceModule.evidenceFileTarget;
  const readLate = vi.fn();
  let queued = false;
  const manifest = vi
    .spyOn(evidenceModule, "evidenceFileTarget")
    .mockImplementation((evidence) => {
      const id = "evidence_id" in evidence ? evidence.evidence_id : undefined;
      if (id === early && !queued) {
        queued = true;
        setImmediate(() =>
          controller.abort(new Error("cancelled cold export")),
        );
      }
      if (id === late) readLate();
      return readTarget(evidence);
    });
  const delivery = vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  );
  try {
    const outcome = await client
      .callTool(
        { name: "export_evidence_bundle", arguments: { path } },
        { signal: controller.signal },
      )
      .then(
        () => "completed",
        (error: unknown) => error,
      );
    await client.ping();
    expect(queued).toBe(true);
    expect(readLate).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      message: expect.stringContaining("cancelled cold export"),
    });
    await expect
      .poll(() =>
        delivery.mock.calls.some(
          ([error]) => error instanceof AnalysisCancelledError,
        ),
      )
      .toBe(true);
    expect(await readdir(root)).toEqual([]);
    expect(session.hasEvidence(late)).toBe(true);

    const result = await client.callTool({
      name: "export_evidence_bundle",
      arguments: { path },
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(readLate).toHaveBeenCalled();
    const bundle = await readEvidenceBundle(path);
    expect(bundle).toEqual({ ok: true, value: expected });
    if (!bundle.ok) throw bundle.error;
    expect(bundle.value.providers[0]?.name).toBe("Fixture \uE000");
    expect(bundle.value.providers.at(-1)?.name).toBe("Fixture 😀");
  } finally {
    controller.abort();
    manifest.mockRestore();
    delivery.mockRestore();
  }
});
