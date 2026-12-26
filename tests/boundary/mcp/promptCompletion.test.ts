import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { ok as resultOk } from "../../../src/domain/result.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createStubHopperProject } from "../../fixtures/hopperProjectFile.js";

import {
  createAnalysisExecution,
  type AnalysisClient,
} from "../../../src/ports/AnalysisProvider.js";
import type { AnalysisProfileCommitment } from "../../../src/domain/analysisProfile.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { ARTIFACT_COMPARISON_EXAMPLE } from "../../../src/contracts/artifactComparisonExample.js";
import { PROCESS_CAPTURE_REFERENCE } from "../../../src/contracts/investigationExamples.js";
import { EMPTY_PROCESS_CAPTURE_EXAMPLE } from "../../../src/domain/process/processCaptureExample.js";
import {
  createEvidence,
  evidenceSubjectInput,
} from "../../../src/domain/evidence.js";
import * as artifactInventoryEvidence from "../../../src/domain/artifactInventoryEvidence.js";
import {
  artifactInspectionResultSchema,
  createArtifactInspection,
} from "../../../src/domain/artifactInspection.js";
import { artifactInventoryResultSchema } from "../../../src/domain/artifactGraph.js";
import { jsonValueSchema } from "../../../src/domain/jsonValue.js";
import { PROCESS_PROVIDER } from "../../../src/domain/process/processEvidenceProvider.js";
import { digestCanonicalValue } from "../../../src/domain/canonicalDigest.js";
import * as processEvidence from "../../../src/application/process/ProcessEvidence.js";
import * as request from "../../../src/server/ErrorEvidenceTransport.js";
import { createPromptCompletionSource } from "../../../src/server/promptCompletion.js";
import {
  createFixtureProviderIdentity,
  observed,
} from "../../fixtures/analysisExecution.js";
import { createAnalysisProfile } from "../../../src/domain/analysisProfile.js";
import { fragmentInventoryEvidence } from "../../fixtures/artifactEvidence.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";

describe("guided prompt completion from live analysis", () => {
  it("reads live documents and complete procedures without ambiguous names", async () => {
    const requests: Array<Readonly<Record<string, unknown>>> = [];
    const session = createTestBinarySession(
      (_target, profile) => client(requests, profile),
      {
        resolveAnalysisProfile: () =>
          Promise.resolve(
            resultOk({
              profile: createAnalysisProfile(createFixtureProviderIdentity(), {
                fixture: true,
              }),
            }),
          ),
      },
    );
    const target = await createStubHopperProject("rea-prompt-completion-");
    expect((await session.open(target)).ok).toBe(true);
    const completion = createPromptCompletionSource(session, session);
    expect(await completion.complete("document", "app")).toEqual([]);
    expect(await completion.complete("procedure", "")).toEqual([]);
    const warmed = await session.execute("list_documents", {});
    if (!warmed.ok) throw warmed.error;

    expect(await completion.complete("document", "app")).toEqual([
      "App",
      "AppTests",
    ]);
    expect(
      await completion.complete("procedure", "", {
        arguments: { document: "App" },
      }),
    ).toEqual(["0x1000", "0x2000", "0x3000", "0x4000", "tail", "unique"]);
    expect(requests).toEqual([{ document: "App" }]);
    expect(await completion.complete("provider", "fix")).toEqual(["fixture"]);
    expect(await completion.complete("document", "x".repeat(4_097))).toEqual(
      [],
    );

    await session.close();
    expect(await completion.complete("document", "")).toEqual([]);
    expect(await completion.complete("procedure", "")).toEqual([]);
  });
});

it("matches an ASCII procedure prefix without normalizing every candidate", async () => {
  const rows = Array.from({ length: 50_000 }, (_, index) => ({
    address: `0x${(0x100000 + index * 4).toString(16)}`,
    value: `Procedure_${index}_WithALongerName`,
  }));
  const completion = createPromptCompletionSource({
    execute: async () =>
      resultOk(createAnalysisExecution(rows, fixtureProvider)),
  });
  const normalize = vi.spyOn(String.prototype, "normalize");
  const lower = vi.spyOn(String.prototype, "toLowerCase");
  onTestFinished(() => {
    normalize.mockRestore();
    lower.mockRestore();
  });

  const matches = await completion.complete("procedure", "procedure_4999", {
    arguments: { document: "App" },
  });
  expect(matches).toEqual(
    [4999, 49990, 49991, 49992, 49993, 49994, 49995, 49996, 49997, 49998, 49999]
      .map((index) => `Procedure_${index}_WithALongerName`)
      .sort(),
  );
  expect(normalize).toHaveBeenCalledTimes(1);
  expect(lower).toHaveBeenCalledTimes(1);
});

it("keeps compatibility normalization for non-ASCII procedure names", async () => {
  const completion = createPromptCompletionSource({
    execute: async () =>
      resultOk(
        createAnalysisExecution(
          [{ address: "0x1", value: "ＡppTests" }],
          fixtureProvider,
        ),
      ),
  });
  const normalize = vi.spyOn(String.prototype, "normalize");
  onTestFinished(() => normalize.mockRestore());
  expect(
    await completion.complete("procedure", "app", {
      arguments: { document: "App" },
    }),
  ).toEqual(["ＡppTests"]);
  expect(normalize).toHaveBeenCalledTimes(2);
});

it("offers only captures admitted by the process comparison identity", async () => {
  const session = createTestBinarySession(() => client([]));
  const captureResult = jsonValueSchema.parse(EMPTY_PROCESS_CAPTURE_EXAMPLE);
  const unsupportedProvider = createEvidence(
    unknownTarget("not-observed"),
    fixtureProvider,
    {
      predicateType: "rea.process-capture",
      operation: "capture_process_scenario",
      parameters: {},
      result: captureResult,
      confidence: "observed",
      authority: "controlled-replay",
      environment: fixtureEnvironment,
    },
  );
  const wrongPredicate = createEvidence(
    unknownTarget("not-observed"),
    PROCESS_PROVIDER,
    {
      predicateType: "rea.other-process-data",
      operation: "capture_process_scenario",
      parameters: {},
      result: captureResult,
      confidence: "observed",
      authority: "controlled-replay",
      environment: fixtureEnvironment,
    },
  );
  const {
    selected_executable_sha256: _selectedDigest,
    executable_identity: _identity,
    executable_sha256,
    ...legacyManifest
  } = EMPTY_PROCESS_CAPTURE_EXAMPLE.manifest;
  const legacyCapture = {
    ...EMPTY_PROCESS_CAPTURE_EXAMPLE,
    manifest: { ...legacyManifest, executable_sha256 },
  };
  const legacyEvidence = createEvidence(
    unknownTarget("not-observed"),
    PROCESS_PROVIDER,
    {
      predicateType: "rea.process-capture",
      operation: "capture_process_scenario",
      parameters: {},
      result: legacyCapture,
      confidence: "observed",
      authority: "controlled-replay",
      environment: fixtureEnvironment,
    },
  );
  for (const evidence of [
    PROCESS_CAPTURE_REFERENCE,
    unsupportedProvider,
    wrongPredicate,
    legacyEvidence,
  ])
    expect(session.recordEvidence(evidence).ok).toBe(true);
  const completion = createPromptCompletionSource(session, session);

  const id = PROCESS_CAPTURE_REFERENCE.evidence_id;
  for (const prefix of ["ev_", id.slice(0, 12), id.toUpperCase()])
    expect(await completion.complete("capture", prefix)).toEqual([id]);
  const rejected = [unsupportedProvider, wrongPredicate, legacyEvidence];
  for (const { evidence_id: invalidId } of rejected)
    expect(await completion.complete("capture", invalidId)).toEqual([]);

  await session.close();
});

describe("guided prompt completion from investigation records", () => {
  it("projects only validated typed identifiers from the evidence ledger", async () => {
    const session = createTestBinarySession(() => client([]));
    const invalidCapture = createEvidence(
      unknownTarget("not-observed"),
      PROCESS_PROVIDER,
      {
        predicateType: "rea.process-capture",
        operation: "capture_process_scenario",
        parameters: {},
        result: {},
        confidence: "observed",
        authority: "controlled-replay",
        environment: fixtureEnvironment,
      },
    );
    const invalidInventory = createEvidence(
      unknownTarget("not-observed"),
      fixtureProvider,
      {
        operation: "fixture_inventory",
        parameters: {},
        result: ARTIFACT_COMPARISON_EXAMPLE.right.normalized_result,
        confidence: "observed",
        authority: "shipped-artifact",
      },
    );
    const inventoryInspection = createArtifactInspection(
      ARTIFACT_COMPARISON_EXAMPLE.left,
    );
    const inventory = artifactInventoryResultSchema.parse(
      ARTIFACT_COMPARISON_EXAMPLE.left.normalized_result,
    );
    const inspectionEvidence = createEvidence(
      unknownTarget("not-observed"),
      fixtureProvider,
      {
        operation: "inspect_artifact",
        parameters: {},
        result: inventoryInspection,
        confidence: "observed",
        authority: "shipped-artifact",
        evidenceLinks: inventoryInspection.evidence_links,
      },
    );
    for (const evidence of [
      ARTIFACT_COMPARISON_EXAMPLE.left,
      inspectionEvidence,
      structuredClone(PROCESS_CAPTURE_REFERENCE),
      invalidCapture,
      invalidInventory,
    ])
      expect(session.recordEvidence(evidence).ok).toBe(true);
    const unknown = session.recordUnknown({
      question: "Which branch handles the fallback?",
      severity: "medium",
      domain: "control-flow",
      supporting_evidence_ids: [],
      contradicting_evidence_ids: [],
      required_authority: "analyst-inference",
      required_confidence: "derived",
      required_environment: null,
      recommended_probes: [],
      relationships: [],
    });
    if (!unknown.ok) throw unknown.error;
    const completion = createPromptCompletionSource(session, session);

    const parses = vi.spyOn(processEvidence, "parseProcessCaptureEvidence");
    onTestFinished(() => {
      parses.mockRestore();
    });
    const id = PROCESS_CAPTURE_REFERENCE.evidence_id;
    expect(await completion.complete("capture", "ev_")).toEqual([id]);
    expect(await completion.complete("capture", id)).toEqual([id]);
    expect(
      await completion.complete("capture", invalidCapture.evidence_id),
    ).toEqual([]);
    expect(parses).toHaveBeenCalledTimes(2);
    expect(parses).toHaveBeenCalledWith(invalidCapture);
    expect(await completion.complete("manifest", "ＡＧＭ_")).toEqual([
      inventory.manifest.manifest_id,
    ]);
    expect(await completion.complete("occurrence", "ＯＣＣ_")).toEqual(
      inventory.occurrences.map(({ occurrence_id }) => occurrence_id),
    );
    expect(await completion.complete("manifest", "agm_z")).toEqual([]);
    expect(await completion.complete("occurrence", "occ_z")).toEqual([]);
    expect(await completion.complete("unknown", "unk_")).toEqual([
      unknown.value.unknown_id,
    ]);

    const resolved = session.updateUnknown({
      unknown_id: unknown.value.unknown_id,
      expected_revision: unknown.value.revision,
      status: "resolved",
      severity: unknown.value.severity,
      supporting_evidence_ids: unknown.value.supporting_evidence_ids,
      contradicting_evidence_ids: unknown.value.contradicting_evidence_ids,
      required_authority: unknown.value.required_authority,
      required_confidence: unknown.value.required_confidence,
      required_environment: unknown.value.required_environment,
      recommended_probes: unknown.value.recommended_probes,
      relationships: unknown.value.relationships,
      resolution: {
        disposition: "withdrawn",
        rationale: "The requested fallback is outside the current scope.",
        evidence_ids: [],
      },
    });
    expect(resolved.ok).toBe(true);
    expect(await completion.complete("unknown", "")).toEqual([]);
    expect(
      await completion.complete("unknown", unknown.value.unknown_id),
    ).toEqual([]);

    const retained = await completion.complete("evidence", "ev_");
    expect(retained).toEqual(
      session.evidenceInspectionRecords().records.map((row) => row.evidence_id),
    );
    expect((await session.close()).ok).toBe(true);
    expect(await completion.complete("evidence", "ev_")).toEqual(retained);
    expect(await completion.complete("manifest", "agm_")).toEqual([
      inventory.manifest.manifest_id,
    ]);
    expect((await session.resetInvestigation()).ok).toBe(true);
    for (const kind of [
      "evidence",
      "capture",
      "manifest",
      "occurrence",
      "unknown",
    ] as const)
      expect(await completion.complete(kind, "")).toEqual([]);
  });
});

describe("guided prompt completion from retained records", () => {
  it("shares one inventory across authenticated pages when the first completion cancels", async () => {
    const session = createTestBinarySession(() => client([]));
    const { evidence: inspectionEvidence, inventory: completeInventory } =
      await createPagedInspectionEvidence();
    expect(session.recordEvidence(inspectionEvidence).ok).toBe(true);
    const completion = createPromptCompletionSource(session, session);
    const pages = artifactInspectionResultSchema.parse(
      inspectionEvidence.normalized_result,
    ).substeps;
    const firstPage = pages[0]?.evidence.normalized_result;
    const laterPage = pages[1]?.evidence.normalized_result;
    if (firstPage === undefined || laterPage === undefined)
      throw new Error("paged inspection fixture must contain two pages");
    expect(
      artifactInventoryResultSchema.parse(firstPage).occurrences.length,
    ).toBeLessThan(completeInventory.occurrences.length);
    expect(
      artifactInventoryResultSchema.parse(laterPage).occurrences.length,
    ).toBeGreaterThan(0);

    const controller = new AbortController();
    const signal = vi
      .spyOn(request, "currentMcpRequestSignal")
      .mockReturnValueOnce(controller.signal);
    const parse = artifactInventoryEvidence.parseArtifactInventoryEvidenceSteps;
    const parses = vi
      .spyOn(artifactInventoryEvidence, "parseArtifactInventoryEvidenceSteps")
      .mockImplementationOnce(function* (...args) {
        queueMicrotask(() => controller.abort());
        yield;
        return yield* parse(...args);
      });
    onTestFinished(() => {
      parses.mockRestore();
      signal.mockRestore();
    });
    const manifest = completeInventory.manifest.manifest_id;
    const ids = completeInventory.occurrences
      .map(({ occurrence_id }) => occurrence_id)
      .sort();
    const [cancelled, joined] = await Promise.all([
      completion.complete("manifest", "agm_"),
      completion.complete("occurrence", "occ_"),
    ]);
    expect(cancelled).toEqual([]);
    expect(joined).toEqual(ids);
    expect(await completion.complete("manifest", "agm_")).toEqual([manifest]);
    expect(await completion.complete("manifest", manifest)).toEqual([manifest]);
    for (const id of ids) {
      const exact = await completion.complete("occurrence", id.toUpperCase());
      expect(exact).toEqual([id]);
    }
    expect(parses).toHaveBeenCalledOnce();
    expect((await session.resetInvestigation()).ok).toBe(true);
    expect(await completion.complete("occurrence", "")).toEqual([]);

    await session.close();
  });

  it.each([
    "child",
    "coverage",
    "substep-link",
    "declared-subject",
    "carrier-subject",
  ] as const)(
    "rejects inspection completions when %s is invalid",
    async (corruption) => {
      const session = createTestBinarySession(() => client([]));
      const { evidence: inspectionEvidence } =
        await createPagedInspectionEvidence(corruption);
      expect(session.recordEvidence(inspectionEvidence).ok).toBe(true);
      const completion = createPromptCompletionSource(session, session);

      expect(await completion.complete("manifest", "agm_")).toEqual([]);
      expect(await completion.complete("occurrence", "occ_")).toEqual([]);

      await session.close();
    },
  );

  it("orders IDs across standalone inventories regardless of insertion order", async () => {
    const session = createTestBinarySession(() => client([]));
    const records = Object.values(ARTIFACT_COMPARISON_EXAMPLE);
    const completion = createPromptCompletionSource(session, session);
    const inventories = records.map((record) =>
      artifactInventoryResultSchema.parse(record.normalized_result),
    );
    const manifests = inventories.map(({ manifest }) => manifest.manifest_id);
    const occurrences = inventories.flatMap((inventory) =>
      inventory.occurrences.map(({ occurrence_id }) => occurrence_id),
    );

    for (const order of [records, records.toReversed()]) {
      for (const record of order)
        expect(session.recordEvidence(record).ok).toBe(true);
      expect(await completion.complete("manifest", "agm_")).toEqual(
        manifests.toSorted(),
      );
      expect(await completion.complete("occurrence", "occ_")).toEqual(
        occurrences.toSorted(),
      );
      expect((await session.resetInvestigation()).ok).toBe(true);
    }

    await session.close();
  });
});

describe("guided prompt completion from complete inventories", () => {
  it("reads every procedure in one provider call", async () => {
    let calls = 0;
    const procedures = Array.from({ length: 6_000 }, (_, address) => ({
      address: `0x${address.toString(16).padStart(8, "0")}`,
      value: `procedure_${String(address)}`,
    }));
    const bounded = createPromptCompletionSource({
      execute(_operation, parameters) {
        calls += 1;
        expect(parameters).toEqual({});
        return Promise.resolve(observed(procedures));
      },
    });
    const values = await bounded.complete("procedure", "");
    expect(calls).toBe(1);
    expect(values).toHaveLength(12_000);
    expect(values).toContain("0x00000000");
  });

  it.each([
    [
      "valid symbol metadata and an undeclared provider field",
      {
        primary: true,
        dynamic: false,
        external: false,
        type: "function",
        source: "analysis",
      },
      ["0x1000", "main"],
    ],
    ["malformed symbol metadata", { primary: "yes" }, []],
  ] as const)(
    "reads procedure rows with %s through the procedure inventory contract",
    async (_case, symbol, expected) => {
      const completion = createPromptCompletionSource({
        execute: () =>
          Promise.resolve(
            observed([
              { address: "0x1000", value: "main", symbol, provider_rank: 1 },
            ]),
          ),
      });
      expect(await completion.complete("procedure", "")).toEqual(expected);
    },
  );

  it("normalizes Unicode prefixes while preserving distinct exact identifiers", async () => {
    const completion = createPromptCompletionSource({
      execute(operation) {
        return Promise.resolve(
          observed(
            operation === "list_documents"
              ? ["Ａpp", "App", "app", "Zulu", "App"]
              : null,
          ),
        );
      },
    });
    expect(await completion.complete("document", "ＡＰ")).toEqual([
      "App",
      "app",
      "Ａpp",
    ]);

    for (const invalid of [1, ""]) {
      const malformed = createPromptCompletionSource({
        execute: () => Promise.resolve(observed(["valid", invalid])),
      });
      expect(await malformed.complete("document", "val")).toEqual([]);
    }
  });
});

const fixtureProvider = { id: "fixture", name: "Fixture", version: "1" };
const fixtureEnvironment = {
  id: "fixture-linux",
  platform: "linux",
  architecture: "x86_64",
  isolation: "process" as const,
};

type InspectionCorruption =
  | "child"
  | "coverage"
  | "substep-link"
  | "declared-subject"
  | "carrier-subject";

const createPagedInspectionEvidence = async (
  corruption?: InspectionCorruption,
) => {
  const directory = await createTestTempDirectory(
    "rea-prompt-inspection-pages-",
  );
  const path = join(directory, "fixture.app");
  await mkdir(path);
  await Promise.all([
    writeFile(join(path, "first.js"), "first();"),
    writeFile(join(path, "second.js"), "second();"),
  ]);
  const inventoryResult = await inventoryArtifact(path);
  const source = createEvidence(
    artifactInventoryEvidence.artifactInventorySubject(path, inventoryResult),
    fixtureProvider,
    {
      operation: "inventory_artifact",
      parameters: {},
      result: inventoryResult,
      confidence: "observed",
      authority: "shipped-artifact",
    },
  );
  const pages = fragmentInventoryEvidence(source, 2);
  const firstPage = pages[0];
  if (firstPage === undefined) throw new Error("missing first inventory page");
  const base = createArtifactInspection(firstPage);
  const { inspection_id: _inspectionId, ...baseSemantic } = base;
  const substeps = pages.map((evidence) => ({
    substep_id: `ais_${digestCanonicalValue(
      { operation: "inventory_artifact", evidence_id: evidence.evidence_id },
      "Artifact inspection",
    )}`,
    operation: "inventory_artifact" as const,
    status: "completed" as const,
    evidence_id: evidence.evidence_id,
    evidence,
  }));
  const linkedEvidenceIds = [
    ...base.evidence_links,
    ...pages.map(({ evidence_id }) => evidence_id),
  ].sort();
  let inspection = {
    ...baseSemantic,
    substeps,
    evidence_links: [...new Set(linkedEvidenceIds)],
    coverage: {
      ...base.coverage,
      substeps_completed: pages.length,
    },
  };

  if (corruption === "child") {
    const first = inspection.substeps[0];
    if (first === undefined) throw new Error("missing first inspection step");
    const inventory = artifactInventoryResultSchema.parse(
      first.evidence.normalized_result,
    );
    inspection = {
      ...inspection,
      substeps: [
        {
          ...first,
          evidence: {
            ...first.evidence,
            normalized_result: {
              ...inventory,
              limitations: [...inventory.limitations, "Changed after sealing"],
            },
          },
        },
        ...inspection.substeps.slice(1),
      ],
    };
  } else if (corruption === "coverage") {
    inspection = {
      ...inspection,
      coverage: {
        ...inspection.coverage,
        substeps_completed: inspection.substeps.length + 1,
      },
    };
  } else if (corruption === "substep-link") {
    const first = inspection.substeps[0];
    if (first === undefined) throw new Error("missing first inspection step");
    inspection = {
      ...inspection,
      substeps: [
        { ...first, evidence_id: `ev_${"f".repeat(64)}` },
        ...inspection.substeps.slice(1),
      ],
    };
  } else if (corruption === "declared-subject") {
    inspection = {
      ...inspection,
      subject: {
        ...inspection.subject,
        root_artifact_id: `art_${"f".repeat(64)}`,
      },
    };
  }

  const semantic = inspection;
  const result = {
    ...semantic,
    inspection_id: `ai_${digestCanonicalValue(semantic, "Artifact inspection")}`,
  };
  const target = source.subject;
  if (target === null) throw new Error("fixture inventory has no subject");
  const subject = evidenceSubjectInput(target);
  const evidence = createEvidence(
    corruption === "carrier-subject" && "sha256" in subject
      ? { ...subject, sha256: "a".repeat(64) }
      : subject,
    fixtureProvider,
    {
      operation: "inspect_artifact",
      parameters: {},
      result: result,
      confidence: "observed",
      authority: "shipped-artifact",
      evidenceLinks: result.evidence_links,
    },
  );
  return { evidence, inventory: inventoryResult };
};

const client = (
  requests: Array<Readonly<Record<string, unknown>>>,
  analysisProfile?: AnalysisProfileCommitment,
): AnalysisClient => {
  const observe = (value: unknown) =>
    resultOk(
      createAnalysisExecution(
        value,
        analysisProfile?.provider ?? fixtureProvider,
        analysisProfile === undefined ? {} : { analysisProfile },
      ),
    );
  const execute: AnalysisClient["execute"] = (operation, parameters) => {
    if (operation === "list_documents")
      return Promise.resolve(observe(["AppTests", "App", "App"]));
    if (operation === "list_procedures") {
      requests.push(parameters);
      return Promise.resolve(
        observe([
          { address: "0x1000", value: "duplicate" },
          { address: "0x2000", value: "unique" },
          { address: "0x3000", value: "duplicate" },
          { address: "0x4000", value: "tail" },
        ]),
      );
    }
    return Promise.resolve(observe(null));
  };
  return {
    execute,
    executeIfReady: execute,
    close: () => Promise.resolve(resultOk(null)),
  };
};
