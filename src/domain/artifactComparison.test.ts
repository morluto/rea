import { observedFileInventoryEvidence } from "../../tests/fixtures/artifactComparisonInventory.js";
import { unknownTarget } from "./targetIdentity.js";
import { expect, it } from "vitest";
import { ARTIFACT_COMPARISON_EXAMPLE } from "../contracts/artifactComparisonExample.js";
import { compareArtifacts } from "./artifactComparison.js";
import { readComparisonResult } from "./comparisonEvidenceResult.js";
import { EvidenceIntegrityError } from "./evidenceErrors.js";
import { projectAnalysisError } from "./analysisErrorProjection.js";
import {
  artifactInventoryResultSchema,
  type ArtifactInventoryResult,
  type ArtifactNode,
  type ArtifactOccurrence,
} from "./artifactGraph.js";
import {
  artifactEdgeId,
  artifactGraphDigest,
  artifactIdForContent,
  artifactManifestId,
  occurrenceIdForLocation,
} from "./artifactIdentity.js";
import { createEvidence } from "./evidence.js";
import { parseArtifactInventoryEvidence } from "./artifactInventoryEvidence.js";
import {
  artifactInventorySummarySchema,
  projectArtifactInventoryView,
} from "./analysisView/artifactInventoryView.js";
import { resolveArtifactReaderLimits } from "./artifactReaderLimits.js";
import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";

const changedDimensions = (...dimensions: string[]) => ({
  status: "changed",
  changes: [{ classification: "changed", dimensions }],
});

const expectedPathChange = (
  logicalPath: string,
  classification: string,
  dimension: string,
) =>
  expect.objectContaining({
    logical_path: logicalPath,
    classification,
    dimensions: [dimension],
  });

const inventoryCarrier = (inventory: ArtifactInventoryResult) =>
  observedFileInventoryEvidence(inventory, "packing-observation");

const commit = (inventory: ArtifactInventoryResult) => {
  const graphSha256 = artifactGraphDigest({
    nodes: inventory.nodes,
    occurrences: inventory.occurrences,
    edges: inventory.edges,
    contradictions: inventory.integrity_contradictions,
  });
  inventory.manifest.graph_sha256 = graphSha256;
  inventory.manifest.manifest_id = artifactManifestId(
    inventory.manifest.root_artifact_id,
    graphSha256,
  );
  return inventoryCarrier(inventory);
};

const relationInventory = (
  secondContent = "2",
  firstRelation: ArtifactInventoryResult["edges"][number]["relation"] = "contains",
) => {
  const inventory = artifactInventoryResultSchema.parse(
    ARTIFACT_COMPARISON_EXAMPLE.left.normalized_result,
  );
  const root = inventory.occurrences[0]!;
  const rootNode = inventory.nodes[0]!;
  const rootId = inventory.manifest.root_artifact_id;
  const members = [
    { path: "one.js", digit: "1", relation: firstRelation },
    { path: "two.js", digit: secondContent, relation: "contains" },
  ] as const;
  for (const [ordinal, { path, digit, relation }] of members.entries()) {
    const sha256 = digit.repeat(64);
    const artifactId = artifactIdForContent(sha256);
    const occurrence: ArtifactOccurrence = {
      ...root,
      occurrence_id: occurrenceIdForLocation({
        rootArtifactId: rootId,
        logicalPath: path,
        entryKind: "file",
      }),
      artifact_id: artifactId,
      parent_occurrence_id: root.occurrence_id,
      logical_path: path,
    };
    const edge = {
      ordinal,
      parent_artifact_id: rootId,
      relation,
      occurrence_id: occurrence.occurrence_id,
      producer: null,
    };
    inventory.nodes.push({ ...rootNode, artifact_id: artifactId, sha256 });
    inventory.occurrences.push(occurrence);
    inventory.edges.push({
      ...edge,
      edge_id: artifactEdgeId(edge, occurrence),
    });
  }
  inventory.nodes.sort((left, right) =>
    compareUnicodeCodePoints(left.artifact_id, right.artifact_id),
  );
  inventory.edges.sort((left, right) =>
    compareUnicodeCodePoints(left.edge_id, right.edge_id),
  );
  inventory.coverage = { scope: "container-entries", status: "complete" };
  inventory.manifest.node_count = inventory.nodes.length;
  inventory.manifest.occurrence_count = inventory.occurrences.length;
  inventory.manifest.edge_count = inventory.edges.length;
  return { inventory, evidence: commit(inventory) };
};

it.each([
  {
    side: "left",
    hashStatus: "verified",
    classification: "unknown",
    dimensions: ["availability"],
  },
  {
    side: "right",
    hashStatus: "mismatched",
    classification: "contradiction",
    dimensions: ["availability", "integrity"],
  },
] as const)(
  "keeps duplicate path groups $classification with $hashStatus bytes on the $side",
  ({ side, hashStatus, classification, dimensions }) => {
    const { inventory: left } = relationInventory();
    const { inventory: right } = relationInventory("3");
    const grouped = side === "left" ? left : right;
    const duplicate = grouped.occurrences[1]!;
    grouped.occurrences.splice(2, 0, {
      ...duplicate,
      occurrence_id: occurrenceIdForLocation({
        rootArtifactId: grouped.manifest.root_artifact_id,
        logicalPath: duplicate.logical_path,
        entryKind: duplicate.entry_kind,
        duplicateOrdinal: 1,
      }),
      hash_status: hashStatus,
    });
    grouped.manifest.occurrence_count++;
    const compared = compareArtifacts(commit(left), commit(right));
    expect(
      compared.changes.filter(({ logical_path }) => logical_path !== "."),
    ).toEqual([
      expect.objectContaining({
        logical_path: "one.js",
        classification,
        dimensions,
        left_occurrence_id: null,
        right_occurrence_id: null,
      }),
      expect.objectContaining({
        logical_path: "two.js",
        classification: "changed",
      }),
    ]);
  },
);

it.each([
  { absent: "left", absentCoverage: "complete", classification: "added" },
  { absent: "right", absentCoverage: "complete", classification: "removed" },
  { absent: "left", absentCoverage: "unknown", classification: "unknown" },
  { absent: "right", absentCoverage: "unknown", classification: "unknown" },
] as const)(
  "classifies a member missing on the $absent with $absentCoverage coverage as $classification",
  ({ absent, absentCoverage, classification }) => {
    const { inventory: present } = relationInventory();
    const { inventory: missing } = relationInventory();
    const entry = missing.occurrences.find(
      ({ logical_path }) => logical_path === "one.js",
    )!;
    missing.occurrences = missing.occurrences.filter((row) => row !== entry);
    missing.nodes = missing.nodes.filter(
      ({ artifact_id }) => artifact_id !== entry.artifact_id,
    );
    missing.edges = missing.edges.filter(
      ({ occurrence_id }) => occurrence_id !== entry.occurrence_id,
    );
    missing.manifest.occurrence_count = missing.occurrences.length;
    missing.manifest.node_count = missing.nodes.length;
    missing.manifest.edge_count = missing.edges.length;
    missing.coverage = { scope: "container-entries", status: absentCoverage };
    present.coverage = {
      scope: "container-entries",
      status: absentCoverage === "complete" ? "unknown" : "complete",
    };
    const missingEvidence = commit(missing);
    const presentEvidence = commit(present);
    const result =
      absent === "left"
        ? compareArtifacts(missingEvidence, presentEvidence)
        : compareArtifacts(presentEvidence, missingEvidence);
    expect(result.status).toBe("unknown");
    expect(
      result.changes.find(({ logical_path }) => logical_path === "one.js"),
    ).toMatchObject({
      classification,
      dimensions: [classification === "unknown" ? "availability" : "content"],
    });
    expect(result.summary.added).toBe(classification === "added" ? 1 : 0);
    expect(result.summary.removed).toBe(classification === "removed" ? 1 : 0);
  },
);

it("reauthenticates an inventory whose caller can still change its contents", () => {
  const { inventory, evidence } = relationInventory();
  const source = Object.freeze({ ...evidence, normalized_result: inventory });
  expect(compareArtifacts(source, evidence).status).toBe("unchanged");

  inventory.manifest.edge_count += 1;
  expect(() => compareArtifacts(source, evidence)).toThrow(
    EvidenceIntegrityError,
  );
});

it.each(["left", "right"] as const)(
  "does not infer a relation change from an omitted edge on the %s",
  (partialSide) => {
    const { inventory, evidence } = relationInventory();
    const omitted = inventory.occurrences.find(
      ({ logical_path }) => logical_path === "one.js",
    )!;
    const page = inventoryCarrier({
      ...inventory,
      edges: inventory.edges.filter(
        ({ occurrence_id }) => occurrence_id !== omitted.occurrence_id,
      ),
    });
    const result =
      partialSide === "left"
        ? compareArtifacts(page, evidence)
        : compareArtifacts(evidence, page);
    expect(result).toMatchObject({
      status: "truncated",
      summary: { changed: 0 },
      changes: expect.arrayContaining([
        expectedPathChange("one.js", "unknown", "availability"),
      ]),
    });
    expect(compareArtifacts(evidence, evidence)).toMatchObject({
      status: "unchanged",
      changes: [],
    });
  },
);

it("keeps a proven content change with incomplete relation observations", () => {
  const left = relationInventory().evidence;
  const { inventory } = relationInventory("3");
  const result = compareArtifacts(
    left,
    inventoryCarrier({ ...inventory, edges: inventory.edges.slice(0, 1) }),
  );
  expect(result).toMatchObject({
    status: "truncated",
    changes: expect.arrayContaining([
      expect.objectContaining({
        logical_path: "two.js",
        classification: "changed",
        dimensions: ["content", "availability"],
      }),
    ]),
  });
});

it("does not infer a relation change when a retained edge's logical parent is omitted", () => {
  const { inventory, evidence } = relationInventory();
  const result = compareArtifacts(
    evidence,
    inventoryCarrier({
      ...inventory,
      occurrences: inventory.occurrences.slice(1),
    }),
  );
  expect(result).toMatchObject({
    status: "truncated",
    summary: { changed: 0 },
    changes: expect.arrayContaining([
      expectedPathChange("one.js", "unknown", "availability"),
    ]),
  });
});

it("compares complete relations when an unrelated node is omitted", () => {
  const left = relationInventory().evidence;
  const { inventory } = relationInventory("2", "embeds");
  const unrelated = inventory.occurrences.find(
    ({ logical_path }) => logical_path === "two.js",
  )!;
  const result = compareArtifacts(
    left,
    inventoryCarrier({
      ...inventory,
      nodes: inventory.nodes.filter(
        ({ artifact_id }) => artifact_id !== unrelated.artifact_id,
      ),
    }),
  );
  expect(result).toMatchObject({
    status: "truncated",
    changes: expect.arrayContaining([
      expectedPathChange("one.js", "changed", "relations"),
    ]),
  });
});

it("preserves producer facts when comparing otherwise identical relationships", () => {
  const { inventory } = relationInventory();
  const member = inventory.occurrences.find(
    ({ logical_path }) => logical_path === "one.js",
  )!;
  const edge = inventory.edges.find(
    ({ occurrence_id }) => occurrence_id === member.occurrence_id,
  )!;
  const producer: NonNullable<typeof edge.producer> = {
    tool: "archive-reader",
    arguments: ["one.js"],
    tool_version: "1",
    executable_sha256: null,
    exit_code: 0,
    effects: ["read"],
  };
  edge.producer = producer;
  const left = commit(inventory);

  edge.producer = {
    effects: ["read"],
    exit_code: 0,
    executable_sha256: null,
    tool_version: "1",
    arguments: ["one.js"],
    tool: "archive-reader",
  };
  expect(compareArtifacts(left, commit(inventory)).changes).toEqual([]);

  edge.producer = { ...producer, arguments: ["--metadata", "one.js"] };
  expect(compareArtifacts(left, commit(inventory)).changes).toEqual([
    expectedPathChange("one.js", "changed", "relations"),
  ]);
});

it("compares containment parents and producer commands independently", () => {
  const { inventory, evidence: original } = relationInventory();
  const member = inventory.occurrences.find(
    ({ logical_path }) => logical_path === "one.js",
  )!;
  const second = inventory.occurrences.find(
    ({ logical_path }) => logical_path === "two.js",
  )!;
  const edge = inventory.edges.find(
    ({ occurrence_id }) => occurrence_id === member.occurrence_id,
  )!;

  const originalParent = member.parent_occurrence_id;
  member.parent_occurrence_id = second.occurrence_id;
  const differentParent = commit(inventory);
  member.parent_occurrence_id = originalParent;

  edge.producer = {
    tool: "fixture",
    arguments: ["left", "right"],
    tool_version: null,
    executable_sha256: null,
    exit_code: 0,
    effects: ["read"],
  };
  const originalProducer = commit(inventory);
  edge.producer.arguments.reverse();
  const differentProducer = commit(inventory);

  for (const [left, right] of [
    [original, differentParent],
    [original, originalProducer],
    [originalProducer, differentProducer],
  ] as const) {
    expect(compareArtifacts(left, right).changes).toEqual([
      expectedPathChange("one.js", "changed", "relations"),
    ]);
  }
  expect(compareArtifacts(originalProducer, originalProducer).changes).toEqual(
    [],
  );
});

it("keeps a historical edge and its Evidence while reporting omitted coverage as unknown", () => {
  const { inventory, evidence } = relationInventory();
  const oldInventory = structuredClone(inventory);
  const occurrence = oldInventory.occurrences.find(
    ({ logical_path }) => logical_path === "one.js",
  )!;
  delete occurrence.relationship_coverage;
  const historical = commit(oldInventory);
  const parsed = parseArtifactInventoryEvidence(historical);
  expect(parsed.evidence[0]).toEqual(historical);
  expect(parsed.inventory.manifest).toEqual(oldInventory.manifest);
  expect(parsed.inventory.edges).toEqual(oldInventory.edges);
  expect(
    parsed.inventory.occurrences.find(
      ({ occurrence_id }) => occurrence_id === occurrence.occurrence_id,
    ),
  ).not.toHaveProperty("relationship_coverage");
  expect(compareArtifacts(historical, evidence)).toMatchObject({
    status: "unknown",
    changes: [
      {
        logical_path: "one.js",
        classification: "unknown",
        dimensions: ["availability"],
      },
    ],
  });
});

const observation = (
  facts: Pick<ArtifactOccurrence, "hash_status"> & Partial<ArtifactOccurrence>,
  changedContent = false,
  nodeChanges: Partial<ArtifactNode> = {},
) => {
  const source = changedContent
    ? ARTIFACT_COMPARISON_EXAMPLE.right
    : ARTIFACT_COMPARISON_EXAMPLE.left;
  const inventory = artifactInventoryResultSchema.parse(
    source.normalized_result,
  );
  inventory.occurrences = inventory.occurrences.map((occurrence) => ({
    ...occurrence,
    ...facts,
  }));
  if (facts.artifact_format !== undefined)
    inventory.manifest.root_format = facts.artifact_format;
  inventory.nodes = inventory.nodes.map((node) => ({
    ...node,
    ...nodeChanges,
  }));
  return commit(inventory);
};

const packingObservation = (
  unpacked: boolean | undefined,
  hashStatus: ArtifactOccurrence["hash_status"] = "verified",
  changedContent = false,
  occurrenceChanges: Partial<ArtifactOccurrence> = {},
  nodeChanges: Partial<ArtifactNode> = {},
) =>
  observation(
    {
      ...(unpacked === undefined ? {} : { unpacked }),
      hash_status: hashStatus,
      ...occurrenceChanges,
    },
    changedContent,
    nodeChanges,
  );

const unknownAvailabilityChange = () => ({
  status: "unknown",
  changes: [{ classification: "unknown", dimensions: ["availability"] }],
});

it.each([
  [{ artifact_kind: "unknown" }, { artifact_kind: "javascript" }, "verified"],
  [{ artifact_kind: "javascript" }, { artifact_kind: "unknown" }, "verified"],
  [
    { artifact_format: "unknown" },
    { artifact_format: "javascript-bundle" },
    "verified",
  ],
  [
    { artifact_format: "javascript-bundle" },
    { artifact_format: "unknown" },
    "verified",
  ],
  [
    { artifact_kind: "unknown" },
    { artifact_kind: "javascript" },
    "unavailable",
  ],
  [
    { artifact_format: "unknown" },
    { artifact_format: "javascript-bundle" },
    "unavailable",
  ],
] as const)(
  "keeps an unknown occurrence classification uncertain",
  (left, right, hashStatus) => {
    const result = compareArtifacts(
      packingObservation(undefined, hashStatus, false, left),
      packingObservation(undefined, "verified", false, right),
    );
    expect(result).toMatchObject(unknownAvailabilityChange());
  },
);

it("retains definite kind and format changes between known occurrence values", () => {
  const result = compareArtifacts(
    packingObservation(undefined, "verified", false, {
      artifact_kind: "javascript",
      artifact_format: "javascript-bundle",
    }),
    packingObservation(undefined, "verified", false, {
      artifact_kind: "resource",
      artifact_format: "file",
    }),
  );
  expect(result).toMatchObject(changedDimensions("kind", "format"));
});

it.each(["media_type", "architecture"] as const)(
  "keeps missing node %s uncertain without claiming metadata change",
  (field) => {
    const result = compareArtifacts(
      packingObservation(undefined, "verified", false, {}, { [field]: null }),
      packingObservation(
        undefined,
        "verified",
        false,
        {},
        { [field]: "known" },
      ),
    );
    expect(result).toMatchObject(unknownAvailabilityChange());
  },
);

it.each([true, false, undefined])(
  "retains equality for matching packing observations %s",
  (unpacked) => {
    const evidence = packingObservation(unpacked);
    expect(compareArtifacts(evidence, evidence)).toMatchObject({
      status: "unchanged",
      changes: [],
    });
  },
);

it.each([
  [false, true],
  [true, false],
] as const)("compares known packing declarations %s to %s", (left, right) => {
  expect(
    compareArtifacts(packingObservation(left), packingObservation(right)),
  ).toMatchObject(changedDimensions("metadata"));
});

it.each([
  [true, undefined],
  [undefined, true],
  [false, undefined],
  [undefined, false],
] as const)(
  "keeps missing packing metadata unknown: %s to %s",
  (left, right) => {
    const result = compareArtifacts(
      packingObservation(left),
      packingObservation(right),
    );
    expect(result).toMatchObject(unknownAvailabilityChange());
    expect(result.limitations).toEqual([
      expect.stringContaining("omitted metadata may be a legacy observation"),
    ]);
  },
);

it("retains proven content changes alongside unknown packing metadata", () => {
  expect(
    compareArtifacts(
      packingObservation(undefined),
      packingObservation(true, "verified", true),
    ),
  ).toMatchObject(changedDimensions("content", "availability"));
});

it("retains known packing changes when content is unavailable", () => {
  expect(
    compareArtifacts(
      packingObservation(false),
      packingObservation(true, "unavailable"),
    ),
  ).toMatchObject(changedDimensions("metadata", "availability"));
});

it("compares declared digests without using limitation prose", () => {
  const claim = { algorithm: "md5" as const, digest: "ab".repeat(16) };
  const edited = { algorithm: "md5" as const, digest: "cd".repeat(16) };
  const unavailable = (integrity?: {
    readonly algorithm: "md5";
    readonly digest: string;
  }) =>
    observation({
      hash_status: "unavailable",
      limitations: ["same derived note"],
      ...(integrity === undefined ? {} : { declared_integrity: integrity }),
    });
  const changes = (
    left: ReturnType<typeof unavailable>,
    right: ReturnType<typeof unavailable>,
  ) =>
    compareArtifacts(left, right).changes.map(
      ({ classification, dimensions }) => ({ classification, dimensions }),
    );
  const equal = changes(unavailable(claim), unavailable(claim));
  const oneSided = changes(unavailable(claim), unavailable());
  const different = changes(unavailable(claim), unavailable(edited));
  const noted = (
    integrity:
      | { readonly algorithm: "md5"; readonly digest: string }
      | undefined,
    limitations: readonly string[],
  ) =>
    observation({
      hash_status: "unavailable",
      limitations: [...limitations],
      ...(integrity === undefined ? {} : { declared_integrity: integrity }),
    });
  const sameClaimDifferentNotes = changes(
    noted(claim, ["reader caveat"]),
    noted(claim, ["different caveat"]),
  );
  const absentDifferentNotes = changes(
    noted(undefined, ["unread container suffix"]),
    noted(undefined, ["content access failed"]),
  );
  expect(equal.length).toBeGreaterThan(0);
  expect(oneSided).toHaveLength(equal.length);
  expect(different).toHaveLength(equal.length);
  expect(equal).toEqual(
    equal.map(() => ({
      classification: "unknown",
      dimensions: ["availability"],
    })),
  );
  expect(sameClaimDifferentNotes).toEqual(equal);
  expect(absentDifferentNotes).toEqual(equal);
  for (const result of [oneSided, different])
    expect(result).toEqual(
      result.map(() => ({
        classification: "unknown",
        dimensions: ["metadata", "availability"],
      })),
    );
});

it("keeps unavailable content unknown when packing declarations agree", () => {
  expect(
    compareArtifacts(
      packingObservation(true),
      packingObservation(true, "unavailable"),
    ),
  ).toMatchObject(unknownAvailabilityChange());
});

it("keeps integrity contradictions ahead of packing differences", () => {
  expect(
    compareArtifacts(
      packingObservation(false),
      packingObservation(true, "mismatched"),
    ),
  ).toMatchObject({
    status: "contradiction",
    changes: [{ classification: "contradiction", dimensions: ["integrity"] }],
  });
});

type FormatMetadata = NonNullable<ArtifactOccurrence["format_metadata"]>;

const declared = (formatMetadata: FormatMetadata) =>
  observation({ hash_status: "verified", format_metadata: formatMetadata });

const recordObservation = (
  formatMetadata: FormatMetadata | undefined,
  record: {
    readonly content?: string;
    readonly encrypted?: boolean;
    readonly executable?: boolean | null;
    readonly limitations?: string[];
    readonly unpacked?: boolean;
  } = {},
) => {
  const inventory = artifactInventoryResultSchema.parse(
    ARTIFACT_COMPARISON_EXAMPLE.left.normalized_result,
  );
  const root = inventory.occurrences[0];
  if (root === undefined) throw new Error("Missing root occurrence");
  const encrypted = record.encrypted ?? false;
  const sha256 = record.content?.repeat(64);
  const artifactId = sha256 === undefined ? null : artifactIdForContent(sha256);
  if (sha256 !== undefined && artifactId !== null)
    inventory.nodes.push({
      artifact_id: artifactId,
      format: "file",
      sha256,
      size: 0,
      media_type: null,
      architecture: null,
      content_state: "materialized",
      limitations: [],
    });
  inventory.occurrences.push({
    occurrence_id: occurrenceIdForLocation({
      rootArtifactId: inventory.manifest.root_artifact_id,
      logicalPath: "record",
      entryKind: "metadata",
    }),
    artifact_id: artifactId,
    parent_occurrence_id: root.occurrence_id,
    relationship_coverage: artifactId === null ? "unknown" : "complete",
    logical_path: "record",
    entry_kind: "metadata",
    artifact_kind: "package-metadata",
    artifact_format: "unknown",
    declared_size: 0,
    compressed_size: null,
    executable: record.executable === undefined ? false : record.executable,
    encrypted,
    hash_status:
      sha256 !== undefined
        ? "verified"
        : encrypted
          ? "unavailable"
          : "not-hashed",
    source_location: null,
    ...(formatMetadata === undefined
      ? {}
      : { format_metadata: formatMetadata }),
    limitations: record.limitations ?? [],
    ...(record.unpacked === undefined ? {} : { unpacked: record.unpacked }),
  });
  inventory.coverage = { scope: "container-entries", status: "complete" };
  inventory.manifest.node_count = inventory.nodes.length;
  inventory.manifest.occurrence_count = inventory.occurrences.length;
  return commit(inventory);
};

it("keeps missing stored JAR names unknown when reading historical Evidence", () => {
  const jar = (recorded: boolean) => {
    const { inventory } = relationInventory();
    const root = inventory.occurrences[0]!;
    inventory.manifest.root_format = "jar";
    inventory.nodes.find(
      (node) => node.artifact_id === root.artifact_id,
    )!.format = "zip";
    root.artifact_format = "jar";
    root.artifact_kind = "container";
    root.format_metadata = {
      kind: "jar-manifest",
      status: "absent",
      multi_release: false,
      manifest_path: null,
      limit_bytes: null,
      ...(recorded ? { stored_name_overrides: "recorded" as const } : {}),
    };
    if (recorded)
      inventory.occurrences[1]!.format_metadata = {
        kind: "jar-entry",
        stored_name: "other.js",
      };
    return commit(inventory);
  };
  const saved = jar(false);
  const fresh = jar(true);
  for (const [left, right] of [
    [saved, fresh],
    [fresh, saved],
  ] as const) {
    const result = compareArtifacts(left, right);
    expect(result.status).toBe("unknown");
    expect(result.changes).toContainEqual(
      expectedPathChange("one.js", "unknown", "availability"),
    );
    expect(result.changes).toContainEqual(
      expectedPathChange("two.js", "unknown", "availability"),
    );
  }
  expect(compareArtifacts(fresh, fresh).status).toBe("unchanged");
});

it("compares MetaTrader resource declarations with identical payload bytes", () => {
  const resource = {
    kind: "mql-program-entry",
    role: "resource",
    table_index: 0,
    name: "res\\Close.bmp",
    resource_kind: 2,
    record_index: 0,
    unpacked_size: 1080,
  } as const satisfies FormatMetadata;
  const content = { content: "1" };
  const left = recordObservation(resource, content);

  for (const changed of [
    { name: "res\\Open.bmp" },
    { resource_kind: 3 },
    { record_index: 1 },
    { unpacked_size: 2048 },
  ])
    expect(
      compareArtifacts(
        left,
        recordObservation({ ...resource, ...changed }, content),
      ),
      JSON.stringify(changed),
    ).toMatchObject(changedDimensions("metadata"));
  expect(
    compareArtifacts(
      left,
      recordObservation({ ...resource, table_index: 5 }, content),
    ),
  ).toMatchObject({ status: "unchanged" });
});

it.each([null, 7])("leaves a missing SWF shape ID unknown against %s", (id) => {
  const shape = {
    kind: "swf-shape",
    tag_code: 32,
    character_id: null,
    normalized_tag_offset: 16,
    normalized_payload_offset: 18,
    conversion: "malformed",
  } as const satisfies FormatMetadata;
  const content = { content: "1" };
  const left = recordObservation(shape, content);
  expect(
    compareArtifacts(
      left,
      recordObservation({ ...shape, character_id: id }, content),
    ),
  ).toMatchObject(unknownAvailabilityChange());
  expect(
    compareArtifacts(
      left,
      recordObservation({ ...shape, tag_code: 83, character_id: id }, content),
    ).changes,
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ classification: "changed" }),
    ]),
  );
});

it("keeps an unreadable MetaTrader resource name unknown", () => {
  const resource = {
    kind: "mql-program-entry",
    role: "resource",
    table_index: 0,
    name: "res\\Close.bmp",
    resource_kind: 2,
    record_index: 0,
    unpacked_size: 1080,
  } as const satisfies FormatMetadata;
  const content = { content: "1" };
  const result = compareArtifacts(
    recordObservation({ ...resource, name: null }, content),
    recordObservation(resource, content),
  );
  expect(result).toMatchObject(unknownAvailabilityChange());
  expect(
    compareArtifacts(
      recordObservation({ ...resource, name: null }, content),
      recordObservation({ ...resource, resource_kind: 3 }, content),
    ).changes,
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ classification: "changed" }),
    ]),
  );
});

it.each([null, 7])("leaves a missing SWF image ID unknown against %s", (id) => {
  const image = {
    kind: "swf-image",
    tag_code: 21,
    character_id: null,
    normalized_tag_offset: 16,
    normalized_payload_offset: 18,
    conversion: "malformed",
    image_format: null,
    width: null,
    height: null,
  } as const satisfies FormatMetadata;
  const content = { content: "1" };
  const left = recordObservation(image, content);
  const right = recordObservation({ ...image, character_id: id }, content);
  expect(compareArtifacts(left, right)).toMatchObject(
    unknownAvailabilityChange(),
  );
  expect(compareArtifacts(right, left)).toMatchObject(
    unknownAvailabilityChange(),
  );
});

it("compares a missing JPEG4 filter setting consistently in both directions", () => {
  const image = {
    kind: "swf-image",
    tag_code: 90,
    character_id: 7,
    normalized_tag_offset: 16,
    normalized_payload_offset: 18,
    conversion: "malformed",
    image_format: null,
    width: null,
    height: null,
  } as const satisfies FormatMetadata;
  const content = { content: "1" };
  const unavailable = recordObservation(image, content);
  const known = (value: number) =>
    recordObservation({ ...image, deblock_raw: value }, content);
  for (const other of [unavailable, known(0), known(192)]) {
    expect(compareArtifacts(unavailable, other)).toMatchObject(
      unknownAvailabilityChange(),
    );
    expect(compareArtifacts(other, unavailable)).toMatchObject(
      unknownAvailabilityChange(),
    );
  }
  expect(compareArtifacts(known(0), known(0))).toMatchObject({
    status: "unchanged",
  });
  expect(compareArtifacts(known(0), known(192))).toMatchObject(
    changedDimensions("metadata"),
  );
});

it("compares NDS CPU entry addresses with identical member content", () => {
  const arm9 = {
    kind: "nds-entry",
    role: "arm9",
    file_id: null,
    ram_address: 0x0200_0000,
    entry_address: 0x0200_0000,
    overlay: null,
  } as const satisfies FormatMetadata;
  const content = { content: "1" };

  expect(
    compareArtifacts(
      recordObservation(arm9, content),
      recordObservation({ ...arm9, entry_address: 0x0200_0004 }, content),
    ),
  ).toMatchObject(changedDimensions("metadata"));
});

it("compares NDS overlay RAM addresses with identical member content and ignores FAT IDs", () => {
  const overlay = {
    kind: "nds-entry",
    role: "arm9-overlay",
    file_id: 2,
    ram_address: null,
    entry_address: null,
    overlay: {
      overlay_id: 0,
      ram_address: 0x0220_0000,
      ram_size: 0x100,
      bss_size: 0,
      static_init_start: 0,
      static_init_end: 0,
      flags: 0,
    },
  } as const satisfies FormatMetadata;
  const content = { content: "1" };
  const left = recordObservation(overlay, content);

  expect(
    compareArtifacts(
      left,
      recordObservation(
        {
          ...overlay,
          overlay: { ...overlay.overlay, ram_address: 0x0220_0100 },
        },
        content,
      ),
    ),
  ).toMatchObject(changedDimensions("metadata"));
  expect(
    compareArtifacts(
      left,
      recordObservation({ ...overlay, file_id: 3 }, content),
    ),
  ).toMatchObject({ status: "unchanged", changes: [] });
});

it("ignores Nintendo 64 dump-order metadata when the served bytes match", () => {
  const program = {
    kind: "n64-rom-entry",
    role: "program",
    source_order: "z64",
    decoded: false,
  } as const satisfies FormatMetadata;
  const content = { content: "1" };
  expect(
    compareArtifacts(
      recordObservation(program, content),
      recordObservation(
        { ...program, source_order: "v64", decoded: true },
        content,
      ),
    ),
  ).toMatchObject({ status: "unchanged", changes: [] });

  const root = {
    kind: "n64-rom",
    source_order: "z64",
    rom_bytes: 0x1008,
    pi_dom1_config: 0x8037_1240,
    clock_rate: 0x0f,
    boot_address: 0x8000_0400,
    libultra_release: 0x20,
    crc: {
      status: "match",
      declared_crc1: 1,
      declared_crc2: 2,
      computed_crc1: 1,
      computed_crc2: 2,
    },
    ipl3_crc32: 0,
    cic: "6102/7101",
    title_raw_hex: "20".repeat(20),
    title_ascii: "REA TEST".padEnd(20, " "),
    media_byte: 0x4e,
    media_name: "cartridge",
    cartridge_id: "RE",
    cartridge_id_hex: "5245",
    destination_byte: 0x45,
    destination_code: "E",
    destination_name: "North America",
    version: 1,
  } as const satisfies FormatMetadata;
  expect(
    compareArtifacts(
      declared(root),
      declared({
        ...root,
        source_order: "n64",
        crc: { ...root.crc, status: "mismatch" },
      }),
    ),
  ).toMatchObject({ status: "unchanged", changes: [] });
});

it("does not emit a declaration for NDS filesystem files compared against extracted files", () => {
  const fileEntry = {
    kind: "nds-entry",
    role: "file",
    file_id: 2,
    ram_address: null,
    entry_address: null,
    overlay: null,
  } as const satisfies FormatMetadata;
  const extractedFile = observation({ hash_status: "verified" });

  for (const [left, right] of [
    [declared(fileEntry), extractedFile],
    [extractedFile, declared(fileEntry)],
    [declared(fileEntry), declared({ ...fileEntry, file_id: 5 })],
  ] as const) {
    expect(compareArtifacts(left, right)).toMatchObject({
      status: "unchanged",
      changes: [],
      limitations: [],
    });
  }
});

const espImageSegment: FormatMetadata = {
  kind: "esp-image-segment",
  index: 1,
  load_addr: 0x3fc8_8000,
  data_len: 4,
  header_offset: 24,
  classification: "loaded",
};
const movedSegment: FormatMetadata = {
  ...espImageSegment,
  load_addr: 0x3fc8_a000,
};
const runtimeOption: FormatMetadata = {
  kind: "pyinstaller-entry",
  container: "carchive",
  container_name: null,
  index: 1,
  source_name: "pyi-contents-directory _internal",
  type_code: "o",
  relative_offset: 0,
  directory_record_offset: null,
  directory_record_size: null,
  compression_flag: 0,
  bytecode_header: "not-bytecode",
  bytecode_magic: null,
  pyz_status: "not-pyz",
  pyz_sha256: null,
  pyz_python_magic: null,
  pyz_python_version: null,
  pyz_entry_count: null,
  encryption_source: null,
};

it("compares an ESP segment declaration without its layout or derived class", () => {
  expect(
    compareArtifacts(
      declared(espImageSegment),
      declared({
        ...espImageSegment,
        header_offset: 64,
        classification: "unknown",
      }),
    ),
  ).toMatchObject({ status: "unchanged", changes: [] });
  expect(
    compareArtifacts(declared(espImageSegment), declared(movedSegment)),
  ).toMatchObject(changedDimensions("metadata"));
});

const ubiVolume: FormatMetadata = {
  kind: "ubi-volume",
  id: 0,
  name: "rootfs",
  name_bytes_hex: null,
  type: "dynamic",
  reserved_pebs: 4,
  alignment: 1,
  data_pad: 0,
  update_marker: false,
  flags: 0,
  autoresize: false,
  usable_leb_size: 126_976,
  used_ebs: null,
  mapped_leb_count: 2,
  stale_leb_copy_count: 0,
  missing_leb_count: 0,
  first_missing_leb: null,
  data_bytes: 253_952,
  extractable: true,
  source_ranges: [],
};

const amigaHunkEntry: FormatMetadata = {
  kind: "amiga-hunk-entry",
  hunk: 0,
  role: "code",
  memory: "any",
  extended_flags: null,
  declared_bytes: 4,
  stored_bytes: 4,
};

it("compares an Amiga hunk's memory and allocated size", () => {
  expect(
    compareArtifacts(declared(amigaHunkEntry), declared(amigaHunkEntry)),
  ).toMatchObject({ status: "unchanged", changes: [] });
  expect(
    compareArtifacts(
      declared(amigaHunkEntry),
      declared({ ...amigaHunkEntry, hunk: 1, stored_bytes: 8 }),
    ),
  ).toMatchObject({ status: "unchanged", changes: [] });
  expect(
    compareArtifacts(
      declared(amigaHunkEntry),
      declared({ ...amigaHunkEntry, memory: "chip" }),
    ),
  ).toMatchObject({
    status: "changed",
    changes: [{ classification: "changed", dimensions: ["metadata"] }],
  });
  expect(
    compareArtifacts(
      declared(amigaHunkEntry),
      declared({ ...amigaHunkEntry, declared_bytes: 16 }),
    ),
  ).toMatchObject({
    status: "changed",
    changes: [{ classification: "changed", dimensions: ["metadata"] }],
  });
  expect(
    compareArtifacts(
      declared({ ...amigaHunkEntry, memory: "extended", extended_flags: 2 }),
      declared({ ...amigaHunkEntry, memory: "extended", extended_flags: 4 }),
    ),
  ).toMatchObject({
    status: "changed",
    changes: [{ classification: "changed", dimensions: ["metadata"] }],
  });
});

it("compares a UBI volume declaration without its PEB placement", () => {
  expect(
    compareArtifacts(
      declared(ubiVolume),
      declared({
        ...ubiVolume,
        source_ranges: [{ lnum: 0, peb: 7, offset: 7 * 131_072, length: 64 }],
      }),
    ),
  ).toMatchObject({ status: "unchanged", changes: [] });
  expect(
    compareArtifacts(declared(ubiVolume), declared({ ...ubiVolume, id: 1 })),
  ).toMatchObject(changedDimensions("metadata"));
});

const romfsHardlink: FormatMetadata = {
  kind: "romfs-entry",
  header_offset: 0x60,
  entry_type: "hardlink",
  spec_info: 0x40,
  executable: false,
  header_checksum_valid: true,
  source_name: "alias",
  hardlink_target: "etc/a",
};

it("compares a romfs hard link by its target path, not its header offsets", () => {
  expect(
    compareArtifacts(
      recordObservation(romfsHardlink),
      recordObservation({
        ...romfsHardlink,
        header_offset: 0x80,
        spec_info: 0x50,
      }),
    ),
  ).toMatchObject({ status: "unchanged", changes: [] });
  expect(
    compareArtifacts(
      recordObservation(romfsHardlink),
      recordObservation({ ...romfsHardlink, hardlink_target: "etc/b" }),
    ).changes,
  ).toEqual([
    expect.objectContaining({
      logical_path: "record",
      classification: "changed",
      dimensions: ["metadata"],
    }),
  ]);
  expect(
    compareArtifacts(
      recordObservation({ ...romfsHardlink, hardlink_target: null }),
      recordObservation({ ...romfsHardlink, hardlink_target: null }),
    ),
  ).toMatchObject({
    status: "unknown",
    changes: [{ classification: "unknown", dimensions: ["availability"] }],
  });
});

it("compares a romfs name stored as non-UTF-8 bytes by those bytes", () => {
  const romfsFile: FormatMetadata = {
    kind: "romfs-entry",
    header_offset: 0x60,
    entry_type: "file",
    spec_info: 0,
    executable: false,
    header_checksum_valid: true,
    source_name: "\u00e9",
  };
  expect(
    compareArtifacts(
      recordObservation({ ...romfsFile, source_name_bytes_hex: "e9" }),
      recordObservation(romfsFile),
    ).changes,
  ).toEqual([
    expect.objectContaining({
      logical_path: "record",
      classification: "changed",
      dimensions: ["metadata"],
    }),
  ]);
  expect(
    compareArtifacts(
      recordObservation({ ...romfsFile, source_name_bytes_hex: "e9" }),
      recordObservation({ ...romfsFile, source_name_bytes_hex: "e9" }),
    ),
  ).toMatchObject({ status: "unchanged", changes: [] });
});

it("compares a squashfs name stored as non-UTF-8 bytes by those bytes", () => {
  const squashfsFile: FormatMetadata = {
    kind: "squashfs-entry",
    inode: 2,
    inode_type: 2,
    mode: 0o644,
    uid: 0,
    gid: 0,
    mtime: 1_700_000_000,
    link_count: 1,
    data_block_count: 0,
    sparse_block_count: 0,
    fragment_tail_bytes: 4,
  };
  expect(
    compareArtifacts(
      declared({ ...squashfsFile, stored_path_hex: "ff" }),
      declared(squashfsFile),
    ),
  ).toMatchObject(changedDimensions("metadata"));
  expect(
    compareArtifacts(
      declared({ ...squashfsFile, stored_path_hex: "ff" }),
      declared({ ...squashfsFile, stored_path_hex: "ff" }),
    ),
  ).toMatchObject({ status: "unchanged", changes: [] });
  expect(
    compareArtifacts(declared(squashfsFile), declared(squashfsFile)),
  ).toMatchObject({ status: "unchanged", changes: [] });
});

it("compares a romfs name by its stored spelling, not its NFC path", () => {
  const romfsFile: FormatMetadata = {
    kind: "romfs-entry",
    header_offset: 0x60,
    entry_type: "file",
    spec_info: 0,
    executable: false,
    header_checksum_valid: true,
    source_name: "\u00e9",
  };
  expect(
    compareArtifacts(
      recordObservation(romfsFile),
      recordObservation({ ...romfsFile, source_name: "e\u0301" }),
    ).changes,
  ).toEqual([
    expect.objectContaining({
      logical_path: "record",
      classification: "changed",
      dimensions: ["metadata"],
    }),
  ]);
});

it("retains a changed declaration when content is unavailable", () => {
  expect(
    compareArtifacts(
      declared(espImageSegment),
      observation({
        hash_status: "unavailable",
        format_metadata: movedSegment,
      }),
    ),
  ).toMatchObject(changedDimensions("metadata", "availability"));
  expect(
    compareArtifacts(
      declared(espImageSegment),
      observation({
        hash_status: "unavailable",
        format_metadata: movedSegment,
        executable: true,
      }),
    ).changes,
  ).toMatchObject([
    {
      classification: "changed",
      dimensions: ["executable", "metadata", "availability"],
    },
  ]);
});

it.each([
  ["one side omits it", undefined],
  ["the other side records another kind", runtimeOption],
] as const)("keeps a declaration unknown when %s", (_case, other) => {
  const result = compareArtifacts(
    declared(espImageSegment),
    other === undefined
      ? observation({ hash_status: "verified" })
      : declared(other),
  );
  expect(result).toMatchObject(unknownAvailabilityChange());
  expect(result.limitations).toEqual([
    expect.stringMatching(
      /metadata declarations are missing.*complete declaration unavailable/u,
    ),
  ]);
});

it("does not compare ESP signature block metadata", () => {
  const block: FormatMetadata = {
    kind: "esp-image-signature-block",
    index: 0,
    version: 2,
    scheme: "rsa",
    sha_version: null,
    curve_id: null,
    digest_algorithm: "sha256",
    image_digest: "a".repeat(64),
    image_digest_matches: true,
    public_key_sha256: "b".repeat(64),
    signature_status: "unverified",
  };
  for (const other of [
    declared({ ...block, image_digest_matches: false }),
    observation({ hash_status: "verified" }),
  ])
    expect(compareArtifacts(declared(block), other)).toMatchObject({
      status: "unchanged",
      changes: [],
      limitations: [],
    });
});

it("does not compare HEX region metadata, which the region's path encodes", () => {
  const region: FormatMetadata = {
    kind: "hex-record-region",
    start_address: 0x0800_0000,
    end_address: 0x0800_001f,
    length: 32,
    record_count: 2,
    first_line: 1,
    last_line: 2,
  };
  for (const other of [
    declared({ ...region, record_count: 4, first_line: 3, last_line: 6 }),
    observation({ hash_status: "verified" }),
  ])
    expect(compareArtifacts(declared(region), other)).toMatchObject({
      status: "unchanged",
      changes: [],
      limitations: [],
    });
});

it("compares a node-less record of any compared kind by its declaration", () => {
  expect(
    compareArtifacts(
      recordObservation(espImageSegment),
      recordObservation(espImageSegment),
    ),
  ).toMatchObject({ status: "unchanged", changes: [] });
  expect(
    compareArtifacts(
      recordObservation(espImageSegment),
      recordObservation(movedSegment),
    ).changes,
  ).toEqual([expectedPathChange("record", "changed", "metadata")]);
});

it("compares node-less records by declaration and keeps content changes", () => {
  expect(
    compareArtifacts(
      recordObservation(runtimeOption),
      recordObservation(runtimeOption),
    ),
  ).toMatchObject({ status: "unchanged", changes: [] });
  expect(
    compareArtifacts(
      recordObservation(runtimeOption),
      recordObservation({ ...runtimeOption, source_name: "pyi-python-flag O" }),
    ).changes,
  ).toEqual([expectedPathChange("record", "changed", "metadata")]);
  expect(
    compareArtifacts(
      recordObservation(runtimeOption, { content: "a" }),
      recordObservation(runtimeOption, { content: "b" }),
    ).changes,
  ).toEqual([expectedPathChange("record", "changed", "content")]);
});

it("compares a node-less record's occurrence fields but not its limitations", () => {
  const namespace: FormatMetadata = {
    ...runtimeOption,
    container: "pyz",
    container_name: "PYZ.pyz",
    source_name: "legacy",
    type_code: 3,
  };
  const caveat =
    "Namespace package has no importable bytecode; its declared payload is not materialized.";
  const plain = recordObservation(namespace, { limitations: [caveat] });
  const result = compareArtifacts(
    plain,
    recordObservation(undefined, { encrypted: true, limitations: [caveat] }),
  );
  expect(result.changes).toEqual([
    expect.objectContaining({
      logical_path: "record",
      classification: "changed",
      dimensions: ["metadata", "availability"],
    }),
  ]);
  expect(result.limitations).toEqual([
    expect.stringMatching(
      /metadata declarations are missing.*complete declaration unavailable/u,
    ),
  ]);
  expect(
    compareArtifacts(
      plain,
      recordObservation(namespace, { executable: true, limitations: [caveat] }),
    ).changes,
  ).toEqual([expectedPathChange("record", "changed", "executable")]);
  expect(compareArtifacts(plain, recordObservation(namespace))).toMatchObject({
    status: "unchanged",
    changes: [],
  });
});

it("compares a node-less record's recorded ASAR storage", () => {
  expect(
    compareArtifacts(
      recordObservation(runtimeOption, { unpacked: false }),
      recordObservation(runtimeOption, { unpacked: true }),
    ).changes,
  ).toEqual([expectedPathChange("record", "changed", "metadata")]);
  expect(
    compareArtifacts(
      recordObservation(runtimeOption, { unpacked: true }),
      recordObservation(runtimeOption),
    ),
  ).toMatchObject(unknownAvailabilityChange());
});

it("names the constraint an unchanged comparison with changes violates", () => {
  const changed = compareArtifacts(
    ARTIFACT_COMPARISON_EXAMPLE.left,
    ARTIFACT_COMPARISON_EXAMPLE.right,
  );
  const read = readComparisonResult(
    createEvidence(
      unknownTarget("not-observed"),
      ARTIFACT_COMPARISON_EXAMPLE.left.provider,
      {
        operation: "compare_artifacts",
        parameters: {},
        result: { ...changed, status: "unchanged" },
      },
    ),
    "compare_artifacts",
  );
  if (read.ok) throw new Error("Expected the comparison to be refused");
  expect(projectAnalysisError(read.error)).toMatchObject({
    code: "evidence_integrity_mismatch",
    details: { constraint: "unchanged-has-no-changes" },
  });
});

it("reports stored directory filename spelling changes on symlinks and unavailable entries", () => {
  const nfc = "\u00e9.link";
  const nfd = "e\u0301.link";
  const directoryWithLink = (options: {
    readonly sourcePath?: string;
    readonly hashStatus: ArtifactOccurrence["hash_status"];
    readonly linkTarget?: { readonly text: string; readonly hex: string };
  }) => {
    const inventory = artifactInventoryResultSchema.parse(
      ARTIFACT_COMPARISON_EXAMPLE.left.normalized_result,
    );
    const root = inventory.occurrences[0]!;
    const rootNode = inventory.nodes[0]!;
    const rootId = inventory.manifest.root_artifact_id;
    inventory.manifest.root_format = "directory";
    inventory.nodes = [{ ...rootNode, format: "directory", size: 0 }];
    inventory.occurrences = [
      {
        ...root,
        entry_kind: "directory",
        artifact_kind: "container",
        artifact_format: "directory",
        declared_size: 0,
      },
      {
        occurrence_id: occurrenceIdForLocation({
          rootArtifactId: rootId,
          logicalPath: nfc,
          entryKind: "symlink",
        }),
        artifact_id: null,
        parent_occurrence_id: root.occurrence_id,
        relationship_coverage: "complete",
        logical_path: nfc,
        entry_kind: "symlink",
        artifact_kind: "resource",
        artifact_format: "file",
        declared_size: null,
        compressed_size: null,
        executable: false,
        encrypted: false,
        hash_status: options.hashStatus,
        source_location: null,
        ...(options.sourcePath === undefined
          ? {}
          : { source_path: options.sourcePath }),
        ...(options.linkTarget === undefined
          ? {}
          : { link_target: options.linkTarget }),
        limitations: [],
      },
    ];
    inventory.edges = [];
    inventory.coverage = { scope: "container-entries", status: "complete" };
    inventory.manifest.node_count = inventory.nodes.length;
    inventory.manifest.occurrence_count = inventory.occurrences.length;
    inventory.manifest.edge_count = 0;
    return commit(inventory);
  };

  const linkTarget = {
    text: "target.txt",
    hex: Buffer.from("target.txt", "utf8").toString("hex"),
  };
  expect(
    compareArtifacts(
      directoryWithLink({ hashStatus: "not-hashed", linkTarget }),
      directoryWithLink({
        sourcePath: nfd,
        hashStatus: "not-hashed",
        linkTarget,
      }),
    ),
  ).toMatchObject({
    status: "changed",
    changes: [expectedPathChange(nfc, "changed", "metadata")],
  });

  expect(
    compareArtifacts(
      directoryWithLink({ hashStatus: "unavailable" }),
      directoryWithLink({ sourcePath: nfd, hashStatus: "unavailable" }),
    ),
  ).toMatchObject({
    status: "changed",
    changes: [
      expect.objectContaining({
        logical_path: nfc,
        classification: "changed",
        dimensions: ["metadata", "availability"],
      }),
    ],
  });
});

it("reads, projects, and compares saved inventories whose effective_limits omit android_dtbo", () => {
  const { android_dtbo: _dtbo, ...historicalLimits } =
    resolveArtifactReaderLimits();
  const makeHistoricalEvidence = (secondContent: string) => {
    const base = relationInventory(secondContent);
    const inventory = artifactInventoryResultSchema.parse({
      ...base.inventory,
      effective_limits: historicalLimits,
    });
    return commit(inventory);
  };

  const left = makeHistoricalEvidence("2");
  const right = makeHistoricalEvidence("3");

  const parsedLeft = parseArtifactInventoryEvidence(left);
  expect(parsedLeft.inventory.effectiveLimits).toEqual(historicalLimits);
  expect(
    Object.hasOwn(parsedLeft.inventory.effectiveLimits!, "android_dtbo"),
  ).toBe(false);

  const summaryView = projectArtifactInventoryView(
    {
      predicateType: left.predicate_type,
      evidenceId: left.evidence_id,
      operation: "inventory_artifact",
      subject: left.subject,
      normalizedResult: left.normalized_result,
      limitations: left.limitations,
    },
    { kind: "summary" },
  );
  expect(summaryView.ok).toBe(true);
  if (summaryView.ok && summaryView.value.kind === "summary") {
    const summary = artifactInventorySummarySchema.parse(
      summaryView.value.summary,
    );
    expect(summary.effective_limits).toEqual(historicalLimits);
    expect(Object.hasOwn(summary.effective_limits!, "android_dtbo")).toBe(
      false,
    );
  }

  const compared = compareArtifacts(left, right);
  expect(compared).toMatchObject({
    status: "changed",
    changes: [
      expect.objectContaining({
        logical_path: "two.js",
        classification: "changed",
      }),
    ],
  });
});

it.each([null, false, true])(
  "does not infer executable changes from unknown permissions versus %s",
  (executable) => {
    const result = compareArtifacts(
      packingObservation(undefined, "verified", false, { executable: null }),
      packingObservation(undefined, "verified", false, { executable }),
    );
    expect(result).toMatchObject(unknownAvailabilityChange());
  },
);

it("preserves content changes alongside unknown permissions", () => {
  const result = compareArtifacts(
    packingObservation(undefined, "verified", false, { executable: null }),
    packingObservation(undefined, "verified", true, { executable: true }),
  );
  expect(result.changes[0]).toMatchObject({
    classification: "changed",
    dimensions: expect.arrayContaining(["content", "availability"]),
  });
  expect(result.changes[0]?.dimensions).not.toContain("executable");
});

const arDeclaration = (mode: number | null, external: boolean) => ({
  kind: "ar-entry" as const,
  source_path: "object.o",
  header_offset: 8,
  member_bytes: 4,
  mode,
  uid: null,
  gid: null,
  mtime: null,
  external,
});
it.each([false, true])(
  "keeps ar permission uncertainty for external=%s",
  (external) => {
    for (const mode of [null, 0o644, 0o755]) {
      const left = arDeclaration(null, external);
      const right = arDeclaration(mode, external);
      const result = compareArtifacts(
        external
          ? recordObservation(left, { executable: null })
          : declared(left),
        external
          ? recordObservation(right, {
              executable: mode === null ? null : (mode & 0o111) !== 0,
            })
          : declared(right),
      );
      expect(result.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            classification: "unknown",
            dimensions: ["availability"],
          }),
        ]),
      );
    }
    const result = compareArtifacts(
      external
        ? recordObservation(arDeclaration(0o644, external), {
            executable: false,
          })
        : declared(arDeclaration(0o644, external)),
      external
        ? recordObservation(arDeclaration(0o755, external), {
            executable: true,
          })
        : declared(arDeclaration(0o755, external)),
    );
    expect(result.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          classification: "changed",
          dimensions: expect.arrayContaining(["metadata"]),
        }),
      ]),
    );
  },
);

it("distinguishes nested members of the same external thin archive", () => {
  const metadata = arDeclaration(0o644, true);
  const result = compareArtifacts(
    recordObservation({ ...metadata, nested_member_offset: 84 }),
    recordObservation({ ...metadata, nested_member_offset: 208 }),
  );
  expect(result.changes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        classification: "changed",
        dimensions: ["metadata"],
      }),
    ]),
  );
});
