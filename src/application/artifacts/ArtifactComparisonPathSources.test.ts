import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { inventoryArtifact } from "../../../tests/fixtures/artifactInventory.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { artifactInventorySubject } from "../../domain/artifactInventoryEvidence.js";
import {
  createEvidence,
  evidenceSubjectInput,
  type Evidence,
} from "../../domain/evidence.js";
import { createArtifactInspection } from "../../domain/artifactInspection.js";
import { collectArtifactInventorySourceEvidence } from "./ArtifactInventorySources.js";
import { ARTIFACT_GRAPH_PROVIDER } from "../../domain/investigationProviders.js";
import { unknownTarget } from "../../domain/targetIdentity.js";
import { createEvidenceBundle } from "../../domain/evidenceBundle.js";
import { verifyReconstruction } from "../../../tests/support/verifyReconstruction.js";
import { createTestBinarySession } from "../../../tests/fixtures/binarySession.js";
import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { err, ok } from "../../domain/result.js";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import { inspectAnalysisView } from "../analysisView/AnalysisViewService.js";
import {
  compareArtifactEvidence,
  resolveArtifactComparisonSources,
} from "./ArtifactComparisonEvidence.js";
import {
  executeArtifactPathInspection,
  type ArtifactPathInspectionDependencies,
} from "./ArtifactPathInspection.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { createAnalysisExecution } from "../../ports/AnalysisProvider.js";

const inventoryEvidence = async (
  path: string,
  acquisitionLimits?: { maximumEntries: number; maximumBytes: number },
  evidenceLinks: readonly string[] = [],
): Promise<Evidence> => {
  const inventory = await inventoryArtifact(path, {
    environment: {},
    ...(acquisitionLimits === undefined ? {} : { acquisitionLimits }),
  });
  return createEvidence(
    artifactInventorySubject(path, inventory),
    ARTIFACT_GRAPH_PROVIDER,
    {
      operation: "inventory_artifact",
      parameters: {},
      result: inventory,
      rawResult: null,
      evidenceLinks,
      limitations: inventory.limitations,
    },
  );
};

const build = async (root: string, files: readonly string[]) => {
  await mkdir(root, { recursive: true });
  for (const file of files) await writeFile(join(root, file), file);
};

it("uses known provenance before reading an inspection's embedded inventory", async () => {
  const root = await createTestTempDirectory("rea-compare-provenance-");
  await build(root, ["a.txt"]);
  const inventory = await inventoryEvidence(root);
  const inspection = createArtifactInspection(inventory);
  const carrier = createEvidence(
    evidenceSubjectInput(inventory.subject),
    inventory.provider,
    {
      operation: "inspect_artifact",
      parameters: {},
      result: inspection,
      evidenceLinks: inspection.evidence_links,
    },
  );
  let reads = 0;
  const observed = {
    ...carrier,
    get normalized_result() {
      reads += 1;
      return carrier.normalized_result;
    },
  };
  const lookup = (id: string) =>
    id === inventory.evidence_id ? inventory : undefined;
  const expectedOrder = [inventory.evidence_id, carrier.evidence_id];
  const fromLookup = collectArtifactInventorySourceEvidence([observed], lookup);
  expect(fromLookup.map(({ evidence_id }) => evidence_id)).toEqual(
    expectedOrder,
  );
  expect(fromLookup[0]).toBe(inventory);
  const fromKnownRoots = collectArtifactInventorySourceEvidence(
    [observed, inventory],
    undefined,
  );
  expect(fromKnownRoots.map(({ evidence_id }) => evidence_id)).toEqual(
    expectedOrder,
  );
  expect(reads).toBe(0);
  const fromEmbedded = collectArtifactInventorySourceEvidence(
    [observed],
    undefined,
  );
  expect(fromEmbedded.map(({ evidence_id }) => evidence_id)).toEqual(
    expectedOrder,
  );
  expect(reads).toBe(1);
});

it("collects a deep retained source chain in dependency order", async () => {
  const root = await createTestTempDirectory("rea-compare-depth-");
  await build(root, ["a.txt"]);
  const records = new Map<string, Evidence>();
  let links: readonly string[] = [];
  for (let index = 0; index < 10_000; index += 1) {
    const evidence = createEvidence(
      unknownTarget("not-observed"),
      ARTIFACT_GRAPH_PROVIDER,
      {
        operation: "fixture_observation",
        parameters: { index },
        result: true,
        evidenceLinks: links,
      },
    );
    records.set(evidence.evidence_id, evidence);
    links = [evidence.evidence_id];
  }
  const linkedInventory = await inventoryEvidence(root, undefined, links);
  const side = { kind: "path", path: root } as const;
  const resolved = await resolveArtifactComparisonSources(
    { left: side, right: side },
    (id) => records.get(id),
    { inventoryPath: async () => ok(linkedInventory) },
  );
  if (!resolved.ok) throw resolved.error;
  const actual = resolved.value.sourceEvidence ?? [];
  const expected = [...records.keys(), linkedInventory.evidence_id];
  expect(actual).toHaveLength(expected.length);
  const mismatch = expected.findIndex((id, i) => actual[i]?.evidence_id !== id);
  if (mismatch !== -1)
    expect(actual[mismatch]?.evidence_id, `source at index ${mismatch}`).toBe(
      expected[mismatch],
    );
});

it("keeps the completed left inventory when the right path fails", async () => {
  const base = await createTestTempDirectory("rea-compare-path-failure-");
  const left = join(base, "left");
  await build(left, ["a.txt"]);
  const leftEvidence = await inventoryEvidence(left);
  const failure = new AnalysisInputError("compare_artifacts", undefined, [
    { path: ["right"], reason: "invalid_value", message: "unreadable" },
  ]);

  const resolved = await resolveArtifactComparisonSources(
    {
      left: { kind: "path", path: left },
      right: { kind: "path", path: join(base, "missing") },
    },
    undefined,
    {
      inventoryPath: async (source) =>
        source.path === left ? ok(leftEvidence) : err(failure),
    },
  );

  expect(resolved.ok).toBe(false);
  if (resolved.ok) return;
  expect(resolved.error).toBe(failure);
  expect(resolved.error.argumentObservations).toEqual([
    { argument: "left", observation: leftEvidence },
  ]);
});

it("compares a partial directory's summary as partial instead of refusing it", async () => {
  const base = await createTestTempDirectory("rea-compare-partial-summary-");
  const root = join(base, "build");
  await build(root, ["a.txt", "b.txt", "c.txt"]);
  const partial = await inventoryEvidence(root, {
    maximumEntries: 1,
    maximumBytes: 1 << 20,
  });
  expect(partial.subject.identity).toEqual({
    kind: "unknown",
    reason: "not-observed",
  });
  const records = new Map<string, Evidence>([[partial.evidence_id, partial]]);
  const summary = await inspectAnalysisView(
    {
      source: { kind: "retained-evidence", evidence_id: partial.evidence_id },
      view: { kind: "summary" },
    },
    (id) => records.get(id),
  );
  if (!summary.ok) throw summary.error;
  records.set(summary.value.evidence_id, summary.value);

  const sources = await resolveArtifactComparisonSources(
    {
      left: {
        kind: "retained-evidence",
        evidence_id: summary.value.evidence_id,
      },
      right: { kind: "retained-evidence", evidence_id: partial.evidence_id },
    },
    (id) => records.get(id),
  );
  if (!sources.ok) throw sources.error;
  expect(sources.value.left.evidence_id).toBe(partial.evidence_id);
  const compared = compareArtifactEvidence(sources.value);
  if (!compared.ok) throw compared.error;
  expect(compared.value.comparison.status).toBe("unknown");
  const { left, right } = sources.value;
  expect(left.limitations.length).toBeGreaterThan(0);
  expect(right.limitations.length).toBeGreaterThan(0);
  expect(compared.value.comparison.limitations).toEqual(
    (
      [
        ["Left", left],
        ["Right", right],
      ] as const
    ).flatMap(([side, source]) => [
      expect.stringMatching(
        new RegExp(`^${side}\\b.*traversal coverage is unknown`, "u"),
      ),
      ...source.limitations.map((limitation) => `${side}: ${limitation}`),
    ]),
  );
});

it("settles a structural-artifact claim from two complete directory inventories", async () => {
  const base = await createTestTempDirectory("rea-compare-directory-claim-");
  const original = join(base, "original");
  const same = join(base, "same");
  const changed = join(base, "changed");
  await build(original, ["a.txt", "b.txt"]);
  await build(same, ["a.txt", "b.txt"]);
  await build(changed, ["a.txt", "c.txt"]);
  const left = await inventoryEvidence(original);
  expect(left.subject.identity.kind).toBe("directory");
  const verify = async (reconstruction: string) => {
    const right = await inventoryEvidence(reconstruction);
    const compared = compareArtifactEvidence({ left, right });
    if (!compared.ok) throw compared.error;
    return verifyReconstruction(
      {
        name: "Build output",
        claims: [
          {
            kind: "structural-artifact",
            claim_id: "build-output",
            title: "Build output is unchanged",
            comparison_evidence_id: compared.value.evidence.evidence_id,
            dimension: "overall",
          },
        ],
      },
      createEvidenceBundle([
        ...new Map(
          [left, right, compared.value.evidence].map((record) => [
            record.evidence_id,
            record,
          ]),
        ).values(),
      ]),
    );
  };
  const failed = await verify(changed);
  expect(failed.status).toBe("fail");
  expect(JSON.stringify(failed)).not.toContain(
    "Structural source artifact identity is unavailable.",
  );
  expect((await verify(same)).status).toBe("unknown");
});

it("keeps a partial directory root unknown instead of reporting a false content change against a complete scan", async () => {
  const base = await createTestTempDirectory("rea-compare-partial-root-");
  const root = join(base, "build");
  await build(root, ["a.txt", "b.txt", "c.txt"]);
  const complete = await inventoryEvidence(root);
  const partial = await inventoryEvidence(root, {
    maximumEntries: 1,
    maximumBytes: 1 << 20,
  });

  const mixed = compareArtifactEvidence({ left: complete, right: partial });
  if (!mixed.ok) throw mixed.error;
  const mixedRoot = mixed.value.comparison.changes.find(
    ({ logical_path }) => logical_path === ".",
  );
  expect(mixedRoot).toMatchObject({
    logical_path: ".",
    classification: "unknown",
    dimensions: ["availability"],
  });

  const bothPartial = compareArtifactEvidence({
    left: partial,
    right: partial,
  });
  if (!bothPartial.ok) throw bothPartial.error;
  const partialRoot = bothPartial.value.comparison.changes.find(
    ({ logical_path }) => logical_path === ".",
  );
  expect(partialRoot).toMatchObject({
    logical_path: ".",
    classification: "unknown",
    dimensions: ["availability"],
  });
});

it("retries retained cleanup before starting later path inspections and blocks while cleanup fails", async () => {
  const base = await createTestTempDirectory("rea-path-cleanup-retry-");
  const dir = join(base, "dir");
  await build(dir, ["a.txt"]);
  const scope = new ArtifactResourceScope();
  const retained = scope.forCloseOwners();
  let closeAttempts = 0;
  let allowClose = false;
  onTestFinished(async () => {
    allowClose = true;
    await scope.close();
  });
  let inspectCalls = 0;

  const dependencies: ArtifactPathInspectionDependencies = {
    inspectArtifactDirectory: async (
      _path,
      _parameters,
      _options,
      scopeRef,
    ) => {
      inspectCalls += 1;
      if (inspectCalls === 1) {
        scopeRef?.retain(
          {
            close: async () => {
              closeAttempts += 1;
              if (!allowClose) throw new Error("reader still busy");
            },
          },
          "directory reader",
        );
        return err(
          new ProviderCleanupError(
            ARTIFACT_GRAPH_PROVIDER.id,
            ["directory reader"],
            { reason: "reader still busy" },
          ),
        );
      }
      return ok(createAnalysisExecution(null, ARTIFACT_GRAPH_PROVIDER));
    },
    createArtifactBinarySession: async () => {
      throw new Error("unexpected binary session for directory");
    },
  };

  const inspect = () =>
    executeArtifactPathInspection(dependencies, dir, {}, {}, retained);
  const first = await inspect();
  expect(first.ok).toBe(false);
  expect(inspectCalls).toBe(1);

  const blocked = await inspect();
  expect(blocked.ok).toBe(false);
  if (!blocked.ok)
    expect(projectAnalysisError(blocked.error).code).toBe("cleanup_incomplete");
  expect(closeAttempts).toBe(1);
  expect(inspectCalls).toBe(1);

  allowClose = true;
  const recovered = await inspect();
  expect(recovered.ok).toBe(true);
  expect(closeAttempts).toBe(2);
  expect(inspectCalls).toBe(2);
});

it("cancels a path inspection waiting for retained cleanup", async () => {
  const base = await createTestTempDirectory("rea-path-cleanup-cancel-");
  const dir = join(base, "dir");
  await build(dir, ["a.txt"]);
  const session = createTestBinarySession(() => {
    throw new Error("unexpected artifact session request");
  });
  const gate = phaseGate();
  const controller = new AbortController();
  const reason = { caller: "during retained directory cleanup" };
  const inspect = vi.fn(async () =>
    ok(createAnalysisExecution(null, ARTIFACT_GRAPH_PROVIDER)),
  );
  try {
    session.resourceScope.retain(
      {
        close: async () => {
          await gate.hold();
        },
      },
      "directory reader",
    );
    const pending = executeArtifactPathInspection(
      {
        inspectArtifactDirectory: inspect,
        createArtifactBinarySession: async () => {
          throw new Error("unexpected binary session");
        },
      },
      dir,
      {},
      { signal: controller.signal },
      session.resourceScope,
    );
    const outcome = await gate.reached(pending, "retained cleanup retry");
    controller.abort(reason);
    const settled = await Promise.race([
      pending,
      nextTurn("waiting for retained cleanup" as const),
    ]);
    if (typeof settled === "string") throw new Error(settled);
    expect(settled.ok).toBe(false);
    if (settled.ok) return;
    expect(settled.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      operation: "inspect_artifact",
      cause: reason,
    });
    expect(projectAnalysisError(settled.error)).toMatchObject({
      code: "cancelled",
    });
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    gate.release();
    await session.close();
  }
});
