import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readEvidenceBundle } from "../../../src/application/EvidenceBundleFiles.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import * as evidenceModule from "../../../src/domain/evidence.js";
import {
  createEvidenceBundle,
  isImmutableEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import * as groups from "../../../src/domain/appendToMapList.js";
import * as immutable from "../../../src/domain/immutableJson.js";
import type { JsonValue } from "../../../src/domain/jsonValue.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import {
  createApplicationMcpHarness,
  type ApplicationMcpHarness,
} from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const phases = ["manifest", "history", "freezing", "publication"] as const;

const seedExport = (
  session: ApplicationMcpHarness["session"],
  phase: (typeof phases)[number],
) => {
  const records = Array.from(
    { length: phase === "manifest" || phase === "freezing" ? 768 : 2 },
    (_, index) =>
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
  const early = orderedIds[0]!;
  const late = orderedIds.at(-1)!;
  for (const record of records)
    expect(session.recordEvidence(record).ok).toBe(true);
  const historyIds = new Set<string>();
  if (phase === "history") {
    for (let index = 0; index < 520; index += 1) {
      const result = session.recordUnknown({
        question: `Which path supplied record ${String(index)}?`,
        severity: "high",
        domain: "fixture",
        required_authority: "analyst-inference",
        required_confidence: "observed",
        required_environment: null,
        recommended_probes: [],
        relationships: [],
        supporting_evidence_ids: [],
        contradicting_evidence_ids: [],
      });
      if (!result.ok) throw result.error;
      historyIds.add(result.value.unknown_id);
    }
  }
  const expected =
    phase === "history"
      ? session.exportEvidenceBundle()
      : createEvidenceBundle(records);
  return { early, late, expected, historyIds };
};

it.each(phases)(
  "cancels a cold SDK export during %s and rebuilds the snapshot on retry",
  async (phase) => {
    const root = await createTestTempDirectory(
      "rea-mcp-export-snapshot-cancel-",
    );
    const path = join(root, "bundle.json");
    const session = createTestBinarySession(() => {
      throw new Error("Evidence export must not start a binary provider");
    });
    const { client } = await createApplicationMcpHarness({
      session,
      schemaValidator: createMcpSchemaValidation(),
    });
    const { early, late, expected, historyIds } = seedExport(session, phase);
    const controller = new AbortController();
    const readTarget = evidenceModule.evidenceFileTarget;
    const readLate = vi.fn();
    let queued = false;
    const cancel = () => {
      if (queued) return;
      queued = true;
      setImmediate(() => controller.abort(new Error("cancelled cold export")));
    };
    const append = groups.appendToMapList;
    const visited = new Set<string>();
    const history = vi
      .spyOn(groups, "appendToMapList")
      .mockImplementation((map, key, value) => {
        if (typeof key === "string" && historyIds.has(key)) {
          visited.add(key);
          cancel();
        }
        append(map, key, value);
      });
    const freeze = immutable.freezeOwnedJsonSnapshotSteps;
    const snapshots: JsonValue[] = [];
    const finished = vi.fn();
    const freezing = vi
      .spyOn(immutable, "freezeOwnedJsonSnapshotSteps")
      .mockImplementation(function* <T extends JsonValue>(
        value: T,
      ): Generator<void, T> {
        if (
          typeof value !== "object" ||
          value === null ||
          !("unknowns" in value && "records" in value)
        )
          return yield* freeze(value);
        snapshots.push(value);
        for (const step of freeze(value)) {
          if (phase === "freezing") cancel();
          yield step;
        }
        finished();
        if (phase === "publication") cancel();
        return value;
      });
    const manifest = vi
      .spyOn(evidenceModule, "evidenceFileTarget")
      .mockImplementation((evidence) => {
        const id = "evidence_id" in evidence ? evidence.evidence_id : undefined;
        if (phase === "manifest" && id === early) cancel();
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
      if (phase === "manifest") expect(readLate).not.toHaveBeenCalled();
      if (phase === "history") {
        expect(visited.size).toBeGreaterThan(0);
        expect(visited.size).toBeLessThan(historyIds.size);
      }
      const interruptedFreezing =
        phase === "freezing" || phase === "publication";
      expect(snapshots).toHaveLength(interruptedFreezing ? 1 : 0);
      expect(finished).toHaveBeenCalledTimes(phase === "publication" ? 1 : 0);
      expect(snapshots.some(isImmutableEvidenceBundle)).toBe(false);
      readLate.mockClear();
      expect(await readdir(root)).toEqual([]);
      expect(session.hasEvidence(late)).toBe(true);

      const result = await client.callTool({
        name: "export_evidence_bundle",
        arguments: { path },
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(readLate).toHaveBeenCalled();
      expect(snapshots).toHaveLength(interruptedFreezing ? 2 : 1);
      expect(isImmutableEvidenceBundle(snapshots.at(-1))).toBe(true);
      expect(session.immutableEvidenceBundle()).toBe(snapshots.at(-1));
      if (interruptedFreezing) expect(snapshots[0]).not.toBe(snapshots[1]);
      const bundle = await readEvidenceBundle(path);
      expect(bundle).toEqual({ ok: true, value: expected });
      if (!bundle.ok) throw bundle.error;
      if (phase === "history")
        expect(bundle.value.unknowns).toHaveLength(historyIds.size);
      else {
        expect(bundle.value.providers[0]?.name).toBe("Fixture \uE000");
        expect(bundle.value.providers.at(-1)?.name).toBe("Fixture 😀");
      }
    } finally {
      controller.abort();
      freezing.mockRestore();
      history.mockRestore();
      manifest.mockRestore();
      delivery.mockRestore();
    }
  },
);
