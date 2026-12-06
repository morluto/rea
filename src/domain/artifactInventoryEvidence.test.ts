import {
  fileSubjectTarget,
  changedEvidenceSubject,
} from "../../tests/fixtures/evidenceSubject.js";
import { artifactInventoryResultSchema } from "./artifactGraph.js";
import {
  artifactIdForContent,
  artifactManifestId,
} from "./artifactIdentity.js";
import { EvidenceIntegrityError } from "./evidenceErrors.js";
import { freezeJsonSnapshot } from "./immutableJson.js";
import { expect, it } from "vitest";
import { z } from "zod";

import { ARTIFACT_COMPARISON_EXAMPLE } from "../contracts/artifactComparisonExample.js";
import {
  artifactInspectionSources,
  createArtifactInspection,
} from "./artifactInspection.js";
import {
  ArtifactInventoryValidationError,
  ArtifactInventoryCarrierError,
  parseArtifactInventoryEvidence,
  parseArtifactInspectionInventoryResult,
  type InventorySet,
} from "./artifactInventoryEvidence.js";
import {
  createEvidence,
  immutableEvidence,
  isImmutableEvidence,
} from "./evidence.js";

const inventoryEvidence = ARTIFACT_COMPARISON_EXAMPLE.left;
const target = inventoryEvidence.subject;
if (target === null) throw new Error("Artifact fixture has no target");

/** Full-shaped Nuitka inventory facts over the example inventory's root
 * occurrence: used to test schema acceptance and the
 * complete-inventory reference invariants. */
const nuitkaFact = (rootOccurrenceId: string) =>
  ({
    format_id: "nuitka",
    scope: "root",
    subject_occurrence_ids: [rootOccurrenceId],
    layout_family: "kax-kay-stream",
    carrier: "pe-section",
    compile_mode: "onefile",
    nuitka_version: null,
    python_version: null,
    entry_module: null,
    payload: {
      size: 128,
      archive_mode: "single-stream",
      checksum_layout: "with-crc32",
    },
    constants_blob: null,
    standalone: null,
    modules: [
      {
        module_ref: 0,
        owner_occurrence_id: rootOccurrenceId,
        record_index: 0,
        module_name: "hello",
        source_filename: null,
        architecture: null,
        module_kind: "unknown",
        constant_blob: null,
        protection: "open-source",
        evidence_source: "constants-chunk",
        limitations: [],
      },
    ],
    constants: [
      {
        module_ref: 0,
        index: 0,
        decoded: "complete",
        source_offset: 4,
        value: { value_kind: "int", integer_decimal: "42" },
        repeats_previous: false,
        limitations: [],
      },
    ],
    unattributed_constant_blobs: [],
    module_listing: {
      status: "complete",
      examined_count: 1,
      limitations: [],
    },
    constant_decoding: {
      status: "complete",
      decoded_count: 1,
      partial_count: 0,
      undecoded_count: 0,
      limitations: [],
    },
    limitations: [],
    unknowns: [],
  }) as unknown;

const inspectionEvidence = (result: unknown, subject = target) =>
  createEvidence(fileSubjectTarget(subject), inventoryEvidence.provider, {
    operation: "inspect_artifact",
    parameters: {},
    result,
    confidence: "observed",
    authority: "shipped-artifact",
  });

const inspection = createArtifactInspection(inventoryEvidence);

it.each([
  { occurrence_id: `occ_${"f".repeat(64)}` },
  { artifact_id: null },
  { artifact_format: "unknown" },
  { entry_kind: "directory" },
  { parent_occurrence_id: `occ_${"f".repeat(64)}` },
])("rejects an invalid root on an incomplete inventory page: %j", (patch) => {
  const inventory = artifactInventoryResultSchema.parse(
    inventoryEvidence.normalized_result,
  );
  const carrier = createEvidence(
    fileSubjectTarget(target),
    inventoryEvidence.provider,
    {
      operation: "inventory_artifact",
      parameters: {},
      result: {
        ...inventory,
        nodes: [],
        occurrences: [{ ...inventory.occurrences[0]!, ...patch }],
      },
      confidence: "derived",
      authority: "shipped-artifact",
    },
  );
  expect(() => parseArtifactInventoryEvidence(carrier)).toThrow(
    EvidenceIntegrityError,
  );
});

it("accepts an inspection whose carrier, declaration, and substep identities agree", () => {
  expect(
    parseArtifactInventoryEvidence(inspectionEvidence(inspection)).inventory,
  ).toMatchObject({ complete: true, coverage: { status: "complete" } });
});

it("rejects an inspection carrier whose Evidence subject disagrees with its nested inventory", () => {
  const carrier = inspectionEvidence(
    inspection,
    changedEvidenceSubject(target, { sha256: "a".repeat(64) }),
  );
  try {
    parseArtifactInventoryEvidence(carrier);
    throw new Error("Expected the mismatched subject to be rejected");
  } catch (cause: unknown) {
    expect(cause).toBeInstanceOf(EvidenceIntegrityError);
    expect(cause).toMatchObject({
      message: expect.stringMatching(
        /Evidence subject.*does not match.*root manifest/i,
      ),
      cause: expect.any(ArtifactInventoryValidationError),
    });
  }
});

it("rejects an inspection declaration whose root manifest disagrees with its nested inventory", () => {
  const mismatched = {
    ...inspection,
    subject: {
      ...inspection.subject,
      root_artifact_id: `art_${"f".repeat(64)}`,
    },
  };
  expect(() =>
    parseArtifactInventoryEvidence(inspectionEvidence(mismatched)),
  ).toThrow(
    "Artifact inspection subject does not match its inventory manifest",
  );
});

it("rejects a substep evidence ID that disagrees with its authenticated nested Evidence", () => {
  const [first, ...remaining] = inspection.substeps;
  if (first === undefined) throw new Error("Expected inventory substep");
  const mismatched = {
    ...inspection,
    substeps: [{ ...first, evidence_id: `ev_${"f".repeat(64)}` }, ...remaining],
  };
  expect(() =>
    parseArtifactInventoryEvidence(inspectionEvidence(mismatched)),
  ).toThrow(
    "Artifact inspection substep evidence ID does not match nested Evidence",
  );
});

it("keeps the supplied sealed inventory Evidence as the inspection's substep and source", () => {
  const sealed = immutableEvidence(structuredClone(inventoryEvidence));
  expect(isImmutableEvidence(sealed)).toBe(true);
  const inspection = createArtifactInspection(sealed);
  expect(inspection.substeps[0]!.evidence).toBe(sealed);
  expect(artifactInspectionSources(freezeJsonSnapshot(inspection))).toEqual([
    sealed,
  ]);
  expect(artifactInspectionSources(inspection)[0]).toBe(sealed);

  // An unsealed copy is authenticated and sealed before it is kept.
  const copy = structuredClone(inventoryEvidence);
  const kept = createArtifactInspection(copy).substeps[0]!.evidence;
  expect(isImmutableEvidence(kept)).toBe(true);
  expect(kept).toEqual(sealed);
});

it("retains the authenticated parent's nested facts without a second inventory copy", () => {
  const owned = freezeJsonSnapshot(createArtifactInspection(inventoryEvidence));
  const parsed = parseArtifactInspectionInventoryResult(owned, target);
  expect(parsed.inspection).toBe(owned);
  expect(parsed.inventory.nodes[0]).toBe(
    owned.substeps[0]!.evidence.normalized_result.nodes[0],
  );
});

it.each([0, 1])(
  "locates a stale nested Evidence ID at substep %i and retains its cause",
  (index) => {
    const input = structuredClone(inspection);
    input.substeps.push(structuredClone(input.substeps[0]!));
    input.coverage.substeps_completed = input.substeps.length;
    expect(
      parseArtifactInspectionInventoryResult(input, target).inventory.complete,
    ).toBe(true);
    input.substeps[index]!.evidence.evidence_id = `ev_${"f".repeat(64)}`;
    expect(() =>
      parseArtifactInspectionInventoryResult(input, target),
    ).toThrowError(
      expect.objectContaining({
        issues: [
          expect.objectContaining({
            path: ["substeps", index, "evidence", "evidence_id"],
          }),
        ],
        cause: expect.any(z.ZodError),
      }),
    );
  },
);

it("keeps a commitment failure discovered across individually incomplete pages as Evidence integrity", () => {
  const complete = artifactInventoryResultSchema.parse(
    inventoryEvidence.normalized_result,
  );
  const graphDigest = "f".repeat(64);
  const manifest = {
    ...complete.manifest,
    graph_sha256: graphDigest,
    manifest_id: artifactManifestId(
      complete.manifest.root_artifact_id,
      graphDigest,
    ),
  };
  const page = (includeNodes: boolean) =>
    createEvidence(fileSubjectTarget(target), inventoryEvidence.provider, {
      operation: "inventory_artifact",
      parameters: {},
      confidence: "observed",
      authority: "shipped-artifact",
      result: {
        ...complete,
        manifest,
        nodes: includeNodes ? complete.nodes : [],
        occurrences: includeNodes ? [] : complete.occurrences,
      },
    });
  const nodes = page(true);
  const occurrences = page(false);
  expect(parseArtifactInventoryEvidence(nodes).inventory.complete).toBe(false);
  expect(parseArtifactInventoryEvidence(occurrences).inventory.complete).toBe(
    false,
  );
  expect(() => parseArtifactInventoryEvidence([nodes, occurrences])).toThrow(
    EvidenceIntegrityError,
  );
});

it("reports incompatible independently valid manifests as caller composition", () => {
  expect(() =>
    parseArtifactInventoryEvidence([
      ARTIFACT_COMPARISON_EXAMPLE.left,
      ARTIFACT_COMPARISON_EXAMPLE.right,
    ]),
  ).toThrow(ArtifactInventoryCarrierError);
});

it.each(
  (["nodes", "occurrences", "edges"] as const).flatMap((member) =>
    (["single", "assembled"] as const).map((mode) => ({ member, mode })),
  ),
)(
  "rejects $member exceeding the manifest in $mode pages",
  ({ member, mode }) => {
    const inventory = artifactInventoryResultSchema.parse(
      inventoryEvidence.normalized_result,
    );
    const root = inventory.occurrences[0]!;
    const sha256 = "f".repeat(64);
    const members = {
      nodes: [
        inventory.nodes[0]!,
        {
          ...inventory.nodes[0]!,
          sha256,
          artifact_id: artifactIdForContent(sha256),
        },
      ],
      occurrences: [
        root,
        {
          ...root,
          occurrence_id: `occ_${"f".repeat(64)}`,
          logical_path: "child",
        },
      ],
      edges: ["a", "b"].map((digit) => ({
        edge_id: `edge_${digit.repeat(64)}`,
        ordinal: 0,
        parent_artifact_id: inventory.manifest.root_artifact_id,
        relation: "contains" as const,
        occurrence_id: root.occurrence_id,
        producer: null,
      })),
    };
    const manifest = { ...inventory.manifest, edge_count: 1 };
    const page = (indices: readonly number[]) =>
      createEvidence(fileSubjectTarget(target), inventoryEvidence.provider, {
        operation: "inventory_artifact",
        parameters: {},
        confidence: "observed",
        authority: "shipped-artifact",
        result: {
          ...inventory,
          manifest,
          nodes: [],
          occurrences: [],
          edges: [],
          [member]: indices.map((index) => members[member][index]!),
        },
      });
    const first = page([0]);
    const second = page([1]);
    expect(parseArtifactInventoryEvidence(first).inventory.complete).toBe(
      false,
    );
    expect(parseArtifactInventoryEvidence(second).inventory.complete).toBe(
      false,
    );
    expect(() =>
      parseArtifactInventoryEvidence(
        mode === "single" ? page([0, 1]) : [first, second],
      ),
    ).toThrow(EvidenceIntegrityError);
  },
);

const nuitkaPage = (nuitka: unknown) => {
  const inventory = artifactInventoryResultSchema.parse(
    inventoryEvidence.normalized_result,
  );
  return createEvidence(fileSubjectTarget(target), inventoryEvidence.provider, {
    operation: "inventory_artifact",
    parameters: {},
    confidence: "observed",
    authority: "shipped-artifact",
    result: {
      ...inventory,
      ...(nuitka === undefined ? {} : { nuitka }),
    },
  });
};

const rootOccurrenceId = (inventory: InventorySet): string =>
  inventory.occurrences.find(({ logical_path }) => logical_path === ".")!
    .occurrence_id;

it("retains a complete shaped nuitka inventory fact through Evidence assembly", () => {
  const assembled = parseArtifactInventoryEvidence(
    nuitkaPage(
      nuitkaFact(
        rootOccurrenceId(
          parseArtifactInventoryEvidence(nuitkaPage(undefined)).inventory,
        ),
      ),
    ),
  ).inventory;
  const nuitka = assembled.nuitka as Record<string, unknown>;
  expect(nuitka).toMatchObject({
    format_id: "nuitka",
    scope: "root",
    module_listing: { status: "complete" },
    constant_decoding: { status: "complete", decoded_count: 1 },
  });
  expect(assembled.complete).toBe(true);
});

it.each([
  {
    name: "a dangling subject occurrence id",
    patch: { subject_occurrence_ids: [`occ_${"f".repeat(64)}`] },
  },
  {
    name: "a dangling module owner occurrence id",
    patch: {
      modules: [
        { module_ref: 0, owner_occurrence_id: `occ_${"f".repeat(64)}` },
      ],
    },
  },
  {
    name: "a constant citing an unknown module_ref",
    patch: {
      constants: [
        {
          module_ref: 7,
          index: 0,
          decoded: "complete",
          source_offset: 0,
          value: { value_kind: "none" },
          repeats_previous: false,
          limitations: [],
        },
      ],
    },
  },
])("rejects a complete inventory with $name", ({ patch }) => {
  const base = nuitkaFact(
    rootOccurrenceId(
      parseArtifactInventoryEvidence(nuitkaPage(undefined)).inventory,
    ),
  ) as Record<string, unknown>;
  expect(() =>
    parseArtifactInventoryEvidence(nuitkaPage({ ...base, ...patch })),
  ).toThrow(EvidenceIntegrityError);
});

const danglingId = `occ_${"f".repeat(64)}`;

it.each([
  {
    name: "a dangling standalone entry occurrence id",
    patch: {
      standalone: {
        entry_occurrence_id: danglingId,
        module_occurrence_ids: [],
        runtime_occurrence_ids: [],
        data_occurrence_ids: [],
        evidence_source: [],
        limitations: [],
      },
    },
  },
  {
    name: "a dangling standalone module occurrence id",
    patch: {
      standalone: {
        entry_occurrence_id: null,
        module_occurrence_ids: [danglingId],
        runtime_occurrence_ids: [],
        data_occurrence_ids: [],
        evidence_source: [],
        limitations: [],
      },
    },
  },
])("rejects a complete directory-scope inventory with $name", ({ patch }) => {
  const base = nuitkaFact(
    rootOccurrenceId(
      parseArtifactInventoryEvidence(nuitkaPage(undefined)).inventory,
    ),
  ) as Record<string, unknown>;
  expect(() =>
    parseArtifactInventoryEvidence(
      nuitkaPage({ ...base, scope: "directory", ...patch }),
    ),
  ).toThrow(EvidenceIntegrityError);
});

it("retains a directory-scope standalone fact whose references resolve", () => {
  const assembled = parseArtifactInventoryEvidence(
    nuitkaPage(undefined),
  ).inventory;
  const rootId = rootOccurrenceId(assembled);
  const fact = nuitkaFact(rootId) as Record<string, unknown>;
  const parsed = parseArtifactInventoryEvidence(
    nuitkaPage({
      ...fact,
      scope: "directory",
      standalone: {
        entry_occurrence_id: rootId,
        module_occurrence_ids: [rootId],
        runtime_occurrence_ids: [rootId],
        data_occurrence_ids: [rootId],
        evidence_source: ["carrier-layout"],
        limitations: [],
      },
    }),
  ).inventory;
  expect(parsed.complete).toBe(true);
  expect(parsed.nuitka).toMatchObject({ scope: "directory" });
});

it("keeps nuitka reference checks out of incomplete page sets", () => {
  const inventory = artifactInventoryResultSchema.parse(
    inventoryEvidence.normalized_result,
  );
  const rootId = rootOccurrenceId(
    parseArtifactInventoryEvidence(nuitkaPage(undefined)).inventory,
  );
  const fact = nuitkaFact(rootId) as Record<string, unknown>;
  // Withholding a declared member keeps the assembled set permanently
  // incomplete, so the dangling subject reference stays unchecked.
  const manifest = {
    ...inventory.manifest,
    occurrence_count: inventory.manifest.occurrence_count + 1,
  };
  const page = (withMembers: boolean) =>
    createEvidence(fileSubjectTarget(target), inventoryEvidence.provider, {
      operation: "inventory_artifact",
      parameters: {},
      confidence: "observed",
      authority: "shipped-artifact",
      result: {
        ...inventory,
        manifest,
        nuitka: { ...fact, subject_occurrence_ids: [`occ_${"f".repeat(64)}`] },
        nodes: withMembers ? inventory.nodes : [],
        occurrences: withMembers ? inventory.occurrences : [],
        edges: withMembers ? inventory.edges : [],
      },
    });
  const merged = parseArtifactInventoryEvidence([
    page(true),
    page(false),
  ]).inventory;
  expect(merged.complete).toBe(false);
});
