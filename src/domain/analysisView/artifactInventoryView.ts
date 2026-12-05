import { viewParentIdentity } from "./viewParentIdentity.js";
import { appendToMapList } from "../appendToMapList.js";
import {
  artifactGraphManifestSchema,
  artifactInventoryCoverageSchema,
  artifactNodeSchema,
  artifactOccurrenceSchema,
  artifactOccurrenceRelationshipCoverage,
  artifactEdgeSchema,
  integrityContradictionSchema,
} from "../artifactGraph.js";
import { artifactInspectionResultSchema } from "../artifactInspection.js";
import {
  artifactFormatMetadataSchema,
  type ArtifactFormatMetadata,
} from "../artifactFormatMetadata.js";
import { prefixedDigestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import type { ArtifactOccurrence } from "../artifactGraph.js";
import { isImmutableJsonSnapshot } from "../immutableJson.js";
import { z } from "zod";
import { artifactReaderLimitsSchema } from "../artifactReaderLimits.js";
import { AnalysisInputError } from "../analysisErrorCore.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { uniqueSorted } from "../canonicalOrdering.js";
import { err, ok, type Result } from "../result.js";
import {
  validateArtifactInventorySubject,
  parseArtifactInspectionInventoryResult,
  parseArtifactInventoryResult,
  ArtifactInventoryValidationError,
  type InventorySet,
} from "../artifactInventoryEvidence.js";
import type { ArtifactInspectionResult } from "../artifactInspection.js";
import { filterSet, selectViewRows } from "./selectViewRows.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  assertOwnedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  completeWithinViewCoverage,
  pageViewCoverage,
} from "./analysisViewCoverage.js";
import { analysisViewResultInputError } from "./analysisViewParent.js";
import { ARTIFACT_INVENTORY_VIEW_CAVEATS } from "./artifactInventoryViewCaveats.js";
import {
  compileInventoryPathGlob,
  inventoryPathGlobSchema,
} from "./inventoryPathGlob.js";
import { androidOtaPayloadSummaryMetadataSchema } from "./androidOtaPayloadSummary.js";
import { androidVbmetaSummaryMetadataSchema } from "./androidVbmetaSummary.js";
import { mcubootSummaryMetadataSchema } from "./mcubootSummary.js";
import { ubiImageSummaryMetadataSchema } from "./ubiImageSummary.js";
import { systemdJournalObjectHeaderSchema } from "../formatMetadata/androidAndSystemMetadata.js";
import {
  NUITKA_CONSTANT_VALUE_KINDS,
  nuitkaInventorySummarySchema,
  nuitkaConstantFactsSchema,
  nuitkaInventoryModuleSchema,
  type NuitkaInventory,
} from "../nuitka/nuitkaFacts.js";
import {
  espFlashImageSummaryMetadataSchema,
  summaryRootMetadata,
} from "./espFlashImageSummary.js";

const page = {
  kind: z.literal("inventory"),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().default(64),
};

/** Exact selection intersects filters; record identities always survive projection. */
export const artifactInventoryViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    z.strictObject({
      ...page,
      collection: z.literal("occurrences"),
      occurrence_ids: z.array(prefixedDigestSchema("occ")).optional(),
      logical_paths: z.array(z.string()).optional(),
      entry_kinds: z
        .array(artifactOccurrenceSchema.shape.entry_kind)
        .optional(),
      artifact_kinds: z
        .array(artifactOccurrenceSchema.shape.artifact_kind)
        .optional()
        .describe(
          'Exact recognized artifact kinds, e.g. ["native-addon"]; [] matches none. Unrecognized bytes keep kind unknown.',
        ),
      path_globs: z
        .array(inventoryPathGlobSchema)
        .optional()
        .describe(
          'Whole-path globs over recorded logical paths, any of which may match: * and ? stay within one segment, a ** segment spans segments, e.g. ["lib/*/*.so"], ["META-INF/*"], ["*"] for root entries, ["assets/**"] for everything below; [] matches none. "." names the container itself and never matches.',
        ),
      order_by: z
        .strictObject({
          field: z.enum(["declared_size", "compressed_size"]),
          direction: z.enum(["ascending", "descending"]),
        })
        .optional()
        .describe(
          'Order selected rows by size before paging; unknown sizes come last and ties keep inventory order. Omit for inventory order. The container itself (".") is a sized row; add path_globs ["**"] to rank only its entries.',
        ),
      fields: z.array(artifactOccurrenceSchema.keyof()).optional(),
    }),
    z.strictObject({
      ...page,
      collection: z.literal("nodes"),
      artifact_ids: z.array(prefixedDigestSchema("art")).optional(),
      fields: z.array(artifactNodeSchema.keyof()).optional(),
    }),
    z.strictObject({
      ...page,
      collection: z.enum(["edges", "integrity_contradictions"]),
    }),
    z.strictObject({
      ...page,
      collection: z
        .literal("format_record_headers")
        .describe(
          "Per-record headers of the root artifact past its inline window (systemd journal object headers).",
        ),
      // Its own name: other views' `path` is a semantic selector, such as a
      // devicetree node, that a caller-path rewrite must never touch.
      artifact_path: absoluteLocalPathStringSchema.describe(
        "Absolute local path of the inventoried root file to re-read for this page; it must still match the inventory's root digest. Evidence never selects the file.",
      ),
    }),
    z.strictObject({
      ...page,
      collection: z.literal("nuitka_modules"),
      module_names: z.array(z.string()).optional(),
      module_refs: z.array(z.number().int().nonnegative()).optional(),
      module_kinds: z
        .array(nuitkaInventoryModuleSchema.shape.module_kind)
        .optional(),
      fields: z.array(nuitkaInventoryModuleSchema.keyof()).optional(),
    }),
    z.strictObject({
      ...page,
      collection: z.literal("nuitka_constants"),
      module_refs: z.array(z.number().int().nonnegative()).optional(),
      value_kinds: z.array(z.enum(NUITKA_CONSTANT_VALUE_KINDS)).optional(),
      decoded_statuses: z
        .array(nuitkaConstantFactsSchema.shape.decoded)
        .optional(),
      fields: z.array(nuitkaConstantFactsSchema.keyof()).optional(),
    }),
  ],
);
export const artifactInventoryItemsSchema = z.array(
  z.union([
    artifactNodeSchema.partial().required({ artifact_id: true }).strict(),
    artifactOccurrenceSchema
      .partial()
      .required({
        occurrence_id: true,
        artifact_id: true,
        parent_occurrence_id: true,
      })
      .strict(),
    artifactEdgeSchema,
    integrityContradictionSchema,
    systemdJournalObjectHeaderSchema,
    // Field-projected Nuitka rows keep their identity fields.
    nuitkaInventoryModuleSchema
      .partial()
      .required({ module_ref: true })
      .strict(),
    nuitkaConstantFactsSchema
      .partial()
      .required({ module_ref: true, index: true })
      .strict(),
  ]),
);

/**
 * Formats whose root metadata retains a bounded window of per-record headers,
 * with the exact record total. This is the single list of formats the
 * `format_record_headers` collection pages.
 */
const FORMAT_RECORD_HEADER_TOTALS: Readonly<
  Partial<Record<string, (metadata: ArtifactFormatMetadata) => number | null>>
> = {
  "systemd-journal": (metadata) =>
    metadata.kind === "systemd-journal" ? metadata.object_count : null,
};

/** What a `format_record_headers` page must re-read, from the parent inventory. */
export interface FormatRecordPageSource {
  readonly format: string;
  readonly sha256: string;
  readonly total: number;
}

/**
 * Resolve the root artifact a `format_record_headers` page re-reads. The
 * inventory owner's parsed facts decide the format, digest and total; a format
 * without a record window is refused rather than paged as empty.
 */
export const formatRecordPageSource = (
  parent: AnalysisViewParent,
): Result<FormatRecordPageSource, AnalysisError> => {
  const operation = parent.operation;
  if (operation !== "inventory_artifact" && operation !== "inspect_artifact")
    return err(
      inputError(
        "source",
        "Inventory views require inventory_artifact or inspect_artifact Evidence.",
      ),
    );
  const parsed = parseSource(parent);
  if (!parsed.ok) return parsed;
  const {
    inventory: { manifest },
    rootMetadata: metadata,
  } = parsed.value;
  const total =
    metadata === null
      ? null
      : (FORMAT_RECORD_HEADER_TOTALS[manifest.root_format]?.(metadata) ?? null);
  if (total === null)
    return err(
      inputError(
        "view",
        `format_record_headers pages per-record headers of a root artifact that retains them; ${manifest.root_format} inventory declares none.`,
      ),
    );
  return ok({
    format: manifest.root_format,
    sha256: manifest.root_sha256,
    total,
  });
};

export const artifactInventorySummarySchema = z.strictObject({
  effective_limits: artifactReaderLimitsSchema.exactOptional(),
  source_coverage: artifactInventoryCoverageSchema.exactOptional(),
  available_hash_status_counts: z
    .strictObject({
      verified: z.number().int().nonnegative(),
      mismatched: z.number().int().nonnegative(),
      unavailable: z.number().int().nonnegative(),
      "not-hashed": z.number().int().nonnegative(),
    })
    .exactOptional(),
  manifest: artifactGraphManifestSchema,
  /**
   * An ESP flash layout's nested images appear as summaries here, an
   * Android OTA payload's partition, group and APEX arrays as counts, a
   * vbmeta image's descriptors as counts, and a UBI image's volume array as
   * counts.
   */
  root_format_metadata: z
    .union([
      artifactFormatMetadataSchema,
      espFlashImageSummaryMetadataSchema,
      androidOtaPayloadSummaryMetadataSchema,
      androidVbmetaSummaryMetadataSchema,
      mcubootSummaryMetadataSchema,
      ubiImageSummaryMetadataSchema,
    ])
    .exactOptional(),
  nuitka: nuitkaInventorySummarySchema.exactOptional(),
  available_counts: z.strictObject({
    nodes: z.number().int().nonnegative(),
    occurrences: z.number().int().nonnegative(),
    edges: z.number().int().nonnegative(),
    integrity_contradictions: z.number().int().nonnegative(),
  }),
  observed_entry_kind_counts: z.strictObject({
    file: z.number().int().nonnegative(),
    directory: z.number().int().nonnegative(),
    symlink: z.number().int().nonnegative(),
    slice: z.number().int().nonnegative(),
    metadata: z.number().int().nonnegative().exactOptional(),
  }),
  source_complete: z.boolean(),
  inventory_evidence_ids: z.array(prefixedDigestSchema("ev")).min(1),
  inspection: z
    .strictObject({
      coverage: artifactInspectionResultSchema.shape.coverage,
      unexplored_branches:
        artifactInspectionResultSchema.shape.unexplored_branches,
    })
    .nullable(),
  limitation_count: z.number().int().nonnegative(),
});

const inputError = (
  field: "source" | "view",
  message: string,
): AnalysisInputError =>
  new AnalysisInputError("inspect_analysis_view", undefined, [
    {
      path: [field],
      reason: "invalid_value",
      message,
    },
  ]);

/**
 * Nuitka summary counts: retained `InventorySet.nuitka`
 * facts are projected field-by-field — never recounted; without them the
 * basic counts stay available from confirmed root metadata.
 */
const nuitkaSummaryCounts = (
  inventory: InventorySet,
  rootMetadata: ArtifactFormatMetadata | null,
): z.output<typeof nuitkaInventorySummarySchema> | undefined => {
  const nuitka = inventory.nuitka;
  if (nuitka !== undefined)
    return {
      layout_family: nuitka.layout_family,
      carrier: nuitka.carrier,
      compile_mode: nuitka.compile_mode,
      member_count: inventory.occurrences.filter(
        (occurrence) => occurrence.format_metadata?.kind === "nuitka-entry",
      ).length,
      // Direct projection of the retained Nuitka facts, not a
      // recount across container limitations.
      limitation_count: nuitka.limitations.length,
      scope: nuitka.scope,
      subject_count: nuitka.subject_occurrence_ids.length,
      nuitka_version: nuitka.nuitka_version,
      python_version: nuitka.python_version,
      entry_module: nuitka.entry_module,
      payload_size: nuitka.payload?.size ?? null,
      archive_mode: nuitka.payload?.archive_mode ?? "unknown",
      checksum_layout: nuitka.payload?.checksum_layout ?? "unknown",
      module_count: nuitka.modules.length,
      constant_count: nuitka.constants.length,
      unattributed_blob_count: nuitka.unattributed_constant_blobs.length,
      module_listing_status: nuitka.module_listing.status,
      constant_decoding_status: nuitka.constant_decoding.status,
      protection: nuitka.constants_blob?.protection ?? null,
    };
  if (rootMetadata?.kind !== "nuitka") return undefined;
  return {
    layout_family: rootMetadata.layout_family,
    carrier: rootMetadata.carrier,
    compile_mode: rootMetadata.compile_mode,
    member_count: inventory.occurrences.filter(
      (occurrence) => occurrence.format_metadata?.kind === "nuitka-entry",
    ).length,
    limitation_count: inventory.limitations.length,
  };
};

interface InventoryCounts {
  readonly kinds: Readonly<Record<ArtifactOccurrence["entry_kind"], number>>;
  readonly hashes: Readonly<Record<ArtifactOccurrence["hash_status"], number>>;
}

interface InventorySource {
  readonly inventory: InventorySet;
  readonly evidenceIds: readonly string[];
  readonly inspection: ArtifactInspectionResult | null;
  readonly rootMetadata: ArtifactFormatMetadata | null;
  nodeIndex?: ReadonlyMap<string, number>;
  index?: {
    byId: ReadonlyMap<string, number>;
    byPath: ReadonlyMap<string, readonly number[]>;
    byKind: ReadonlyMap<ArtifactOccurrence["entry_kind"], readonly number[]>;
  };
  counts?: InventoryCounts;
}

/** Reuse the owning inventory integrity/completeness parser for both carriers. */
const checkedSources = new WeakMap<
  object,
  { readonly operation: string; readonly source: InventorySource }
>();

const parseSource = (
  parent: AnalysisViewParent,
): Result<InventorySource, AnalysisError> => {
  const key = parent.normalizedResult;
  const reusable =
    parent.sealedResult === true &&
    typeof key === "object" &&
    key !== null &&
    isImmutableJsonSnapshot(key);
  const cached = reusable ? checkedSources.get(key) : undefined;
  if (cached !== undefined && cached.operation === parent.operation) {
    try {
      validateArtifactInventorySubject(parent.subject, {
        manifest: cached.source.inventory.manifest,
        root_digest: cached.source.inventory.rootDigest,
      });
    } catch (cause: unknown) {
      return sourceFailure(parent.normalizedResult, cause);
    }
    return ok(cached.source);
  }
  const parsed = parseSourceUncached(parent);
  if (parsed.ok && reusable)
    checkedSources.set(key, {
      operation: parent.operation,
      source: parsed.value,
    });
  return parsed;
};

const parseSourceUncached = (
  parent: AnalysisViewParent,
): Result<InventorySource, AnalysisError> => {
  try {
    const { normalizedResult, subject, operation } = parent;
    const source =
      operation === "inventory_artifact"
        ? {
            inventory: parseArtifactInventoryResult(normalizedResult, subject),
            evidenceIds: [],
            inspection: null,
          }
        : parseArtifactInspectionInventoryResult(normalizedResult, subject);
    const rootMetadata =
      source.inventory.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata ?? null;
    return ok({ ...source, rootMetadata });
  } catch (cause: unknown) {
    return sourceFailure(parent.normalizedResult, cause);
  }
};

const sourceFailure = (
  input: unknown,
  cause: unknown,
): Result<never, AnalysisError> => {
  if (cause instanceof z.ZodError)
    return err(analysisViewResultInputError(input, cause));
  if (!(cause instanceof ArtifactInventoryValidationError)) throw cause;
  return err(inputError("source", cause.message));
};

/** Project exact source records; exhausted pages cover available records, not runtime behavior. */
export const projectArtifactInventoryView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const operation = parent.operation;
  if (operation !== "inventory_artifact" && operation !== "inspect_artifact")
    return err(
      inputError(
        "source",
        "Inventory views require inventory_artifact or inspect_artifact Evidence.",
      ),
    );
  if (view.kind !== "summary" && view.kind !== "inventory")
    return err(
      inputError(
        "view",
        "Artifact Evidence supports summary and inventory views.",
      ),
    );
  assertOwnedView<
    SummaryAnalysisView | z.output<typeof artifactInventoryViewRequestSchema>
  >(view, "summary", "inventory");
  const parsed = parseSource(parent);
  if (!parsed.ok) return parsed;
  const source = parsed.value;
  const { inventory, inspection, rootMetadata } = source;
  const evidenceIds =
    inspection === null ? [parent.evidenceId] : source.evidenceIds;
  // Producer traversal coverage is the owner's fact for every format; missing
  // coverage would read as unknown, so every view carries it inline.
  const sourceCoverage = { source_coverage: inventory.coverage };
  const includeHashCounts =
    view.kind === "inventory" ||
    inventory.manifest.root_format === "godot-pck" ||
    inventory.manifest.root_format === "unityfs" ||
    inventory.manifest.root_format === "wxapkg" ||
    inventory.manifest.root_format === "iso9660" ||
    inventory.manifest.root_format === "tar" ||
    inventory.manifest.root_format === "ar" ||
    inventory.manifest.root_format === "dotnet-resources" ||
    inventory.manifest.root_format === "nso" ||
    inventory.manifest.root_format === "nro" ||
    inventory.manifest.root_format === "pyinstaller" ||
    inventory.manifest.root_format === "node-sea" ||
    inventory.manifest.root_format === "intel-hex" ||
    inventory.manifest.root_format === "srec" ||
    inventory.manifest.root_format === "esp-image" ||
    inventory.manifest.root_format === "uf2" ||
    inventory.manifest.root_format === "dfuse" ||
    inventory.manifest.root_format === "bflt" ||
    inventory.manifest.root_format === "esp-flash-image" ||
    inventory.manifest.root_format === "fit" ||
    inventory.manifest.root_format === "swf" ||
    inventory.manifest.root_format === "mcuboot" ||
    inventory.manifest.root_format === "game-boy-rom" ||
    inventory.manifest.root_format === "gba-rom" ||
    inventory.manifest.root_format === "nds" ||
    inventory.manifest.root_format === "mega-drive-rom" ||
    inventory.manifest.root_format === "n64-rom" ||
    inventory.manifest.root_format === "psx-exe" ||
    inventory.manifest.root_format === "qualcomm-mbn" ||
    inventory.manifest.root_format === "apple-img4" ||
    inventory.manifest.root_format === "mql-program" ||
    inventory.manifest.root_format === "esp8266-image" ||
    inventory.manifest.root_format === "android-ota-payload" ||
    inventory.manifest.root_format === "android-vbmeta" ||
    inventory.manifest.root_format === "android-dtbo" ||
    inventory.manifest.root_format === "android-sparse-image" ||
    inventory.manifest.root_format === "ubi-image";
  const counts = inventoryCounts(source);
  const limitations = uniqueSorted([
    ...parent.limitations,
    ...inventory.limitations,
    ...(inspection?.limitations ?? []),
    ...(inventory.nuitka?.limitations ?? []),
  ]);
  const nuitkaCaveats = (() => {
    const nuitka = inventory.nuitka;
    if (nuitka === undefined) return [];
    const protections = [
      nuitka.constants_blob?.protection,
      ...nuitka.modules.map((module) => module.protection),
    ];
    return [
      ...(nuitka.module_listing.status === "unknown"
        ? [ARTIFACT_INVENTORY_VIEW_CAVEATS.nuitkaModuleListingUnknown]
        : []),
      ...(protections.some((protection) => protection !== "open-source")
        ? [ARTIFACT_INVENTORY_VIEW_CAVEATS.nuitkaProtectionRestrictsContent]
        : []),
      ...(nuitka.constant_decoding.status !== "complete"
        ? [ARTIFACT_INVENTORY_VIEW_CAVEATS.nuitkaPartialDecode]
        : []),
    ];
  })();
  const shared = {
    ...viewParentIdentity(parent, operation),
    artifact: {
      path: parent.artifact?.path ?? "",
      sha256: inventory.manifest.root_sha256,
    },
    limitations,
    unknowns: [
      "Inventory does not establish application runtime behavior or complete format-specific analysis.",
      ...nuitkaCaveats,
      ...(inventory.coverage.status === "unknown"
        ? [ARTIFACT_INVENTORY_VIEW_CAVEATS.unknownTraversal]
        : []),
      ...(counts.hashes.unavailable > 0 || counts.hashes["not-hashed"] > 0
        ? [ARTIFACT_INVENTORY_VIEW_CAVEATS.unknownContentHashes]
        : []),
      ...(inventory.complete
        ? []
        : [
            "Parent inventory is partial; counts and exhausted pages cover only available records. Missing matches do not establish absence.",
          ]),
    ],
  } satisfies {
    parent_evidence_id: string;
    parent_operation: "inspect_artifact" | "inventory_artifact";
    parent_digest: string;
    artifact: { path: string; sha256: string };
    limitations: readonly string[];
    unknowns: readonly string[];
  };
  if (view.kind === "summary") {
    const examined =
      inventory.nodes.length +
      inventory.occurrences.length +
      inventory.edges.length;
    const nuitka = nuitkaSummaryCounts(inventory, rootMetadata);
    return ok({
      kind: "summary" as const,
      view,
      summary: {
        ...(inventory.effectiveLimits === undefined
          ? {}
          : { effective_limits: inventory.effectiveLimits }),
        manifest: inventory.manifest,
        available_counts: {
          nodes: inventory.nodes.length,
          occurrences: inventory.occurrences.length,
          edges: inventory.edges.length,
          integrity_contradictions: inventory.integrityContradictions.length,
        },
        observed_entry_kind_counts: {
          file: counts.kinds.file,
          directory: counts.kinds.directory,
          symlink: counts.kinds.symlink,
          slice: counts.kinds.slice,
          ...(counts.kinds.metadata === 0
            ? {}
            : { metadata: counts.kinds.metadata }),
        },
        ...(includeHashCounts
          ? { available_hash_status_counts: counts.hashes }
          : {}),
        source_complete: inventory.complete,
        ...sourceCoverage,
        inventory_evidence_ids: [...evidenceIds],
        ...(rootMetadata === null
          ? {}
          : { root_format_metadata: summaryRootMetadata(rootMetadata) }),
        ...(nuitka === undefined ? {} : { nuitka }),
        inspection:
          inspection === null
            ? null
            : {
                coverage: inspection.coverage,
                unexplored_branches: inspection.unexplored_branches,
              },
        limitation_count: limitations.length,
      },
      coverage: completeWithinViewCoverage(examined),
      ...shared,
    });
  }
  const inventoryPage = <Items extends readonly unknown[]>({
    rows: items,
    total,
  }: {
    rows: Items;
    total: number;
  }) =>
    ok({
      kind: "inventory" as const,
      view,
      manifest: inventory.manifest,
      inventory_evidence_ids: [...evidenceIds],
      source_complete: inventory.complete,
      ...sourceCoverage,
      items,
      coverage: pageViewCoverage(view.offset, items.length, total),
      ...shared,
    });
  if (view.collection === "format_record_headers") {
    // The application read this page from the unchanged root file; the domain
    // only refuses a request that arrived without one.
    const page = parent.formatRecordPage;
    if (page === undefined)
      return err(
        inputError(
          "view",
          "format_record_headers pages are read from the inventoried root file; this source cannot reopen it.",
        ),
      );
    return inventoryPage({ rows: [...page.items], total: page.total });
  }
  if (
    (view.collection === "nuitka_modules" ||
      view.collection === "nuitka_constants") &&
    inventory.nuitka === undefined
  )
    return err(
      inputError(
        "view",
        `${view.collection} requires Evidence with retained Nuitka inventory facts.`,
      ),
    );
  if (view.collection === "occurrences")
    return inventoryPage(occurrencePage(source, view));
  if (view.collection === "nodes") return inventoryPage(nodePage(source, view));
  if (
    view.collection === "nuitka_modules" ||
    view.collection === "nuitka_constants"
  ) {
    const { items, total } = nuitkaPage(inventory, view);
    return inventoryPage({ rows: items, total });
  }
  const rows =
    view.collection === "edges"
      ? inventory.edges
      : inventory.integrityContradictions;
  return inventoryPage({
    rows: rows.slice(view.offset, view.offset + view.limit),
    total: rows.length,
  });
};

const selectInventoryRows = <Source, Row>(
  rows: readonly Source[],
  indices: readonly number[] | undefined,
  view: { readonly offset: number; readonly limit: number },
  project: (row: Source) => Row,
) =>
  indices === undefined
    ? selectViewRows(rows, view, undefined, project)
    : selectViewRows(indices, view, undefined, (index) =>
        project(rows[index]!),
      );

const occurrencePage = (source: InventorySource, view: OccurrenceView) => {
  const rows = source.inventory.occurrences;
  const selected = occurrenceIndices(source, view);
  const indices =
    view.order_by === undefined
      ? selected
      : sizeOrder(rows, selected, view.order_by);
  return selectInventoryRows(rows, indices, view, (row) =>
    selectOccurrenceFields(row, view.fields),
  );
};

/** Stable size order; unknown sizes follow known ones in either direction. */
const sizeOrder = (
  rows: readonly ArtifactOccurrence[],
  selected: number[] | undefined,
  order: NonNullable<OccurrenceView["order_by"]>,
): number[] => {
  const sign = order.direction === "ascending" ? 1 : -1;
  return (selected ?? rows.map((_, index) => index)).sort((left, right) => {
    const a = rows[left]![order.field];
    const b = rows[right]![order.field];
    if (a === b) return left - right;
    if (a === null) return 1;
    if (b === null) return -1;
    return (a - b) * sign;
  });
};

const nodePage = (
  source: InventorySource,
  view: Extract<
    z.output<typeof artifactInventoryViewRequestSchema>,
    { kind: "inventory"; collection: "nodes" }
  >,
) => {
  const indices = nodeIndices(source, view.artifact_ids);
  const rows = source.inventory.nodes;
  return selectInventoryRows(rows, indices, view, (row) =>
    view.fields === undefined
      ? row
      : { ...selectFields(row, view.fields), artifact_id: row.artifact_id },
  );
};

type NuitkaModulesView = Extract<
  z.output<typeof artifactInventoryViewRequestSchema>,
  { kind: "inventory"; collection: "nuitka_modules" }
>;
type NuitkaConstantsView = Extract<
  z.output<typeof artifactInventoryViewRequestSchema>,
  { kind: "inventory"; collection: "nuitka_constants" }
>;

/**
 * Nuitka collections page retained `InventorySet.nuitka` facts in their
 * aggregation order (modules by module_ref, constants by module_ref,index);
 * exact filters select source rows and empty arrays select nothing.
 */
const nuitkaPage = (
  inventory: InventorySet,
  view: NuitkaModulesView | NuitkaConstantsView,
) => {
  // The dispatch above rejects collections whose Evidence retains no
  // Nuitka facts, so the retained facts are present here.
  const nuitka = inventory.nuitka!;
  if (view.collection === "nuitka_modules") {
    const rows = nuitka.modules;
    const indices = nuitkaModuleIndices(rows, view);
    const total = indices?.length ?? rows.length;
    const items = [];
    for (
      let at = view.offset;
      at < Math.min(total, view.offset + view.limit);
      at++
    ) {
      const row = rows[indices?.[at] ?? at]!;
      items.push(
        view.fields === undefined
          ? row
          : {
              ...selectFields(row, view.fields),
              module_ref: row.module_ref,
              owner_occurrence_id: row.owner_occurrence_id,
            },
      );
    }
    return { items, total };
  }
  const rows = nuitka.constants;
  const indices = nuitkaConstantIndices(rows, view);
  const total = indices?.length ?? rows.length;
  const items = [];
  for (
    let at = view.offset;
    at < Math.min(total, view.offset + view.limit);
    at++
  ) {
    const row = rows[indices?.[at] ?? at]!;
    items.push(
      view.fields === undefined
        ? row
        : {
            ...selectFields(row, view.fields),
            module_ref: row.module_ref,
            index: row.index,
          },
    );
  }
  return { items, total };
};

/** Empty filter arrays select nothing; null names match no exact selection. */
const nuitkaModuleIndices = (
  rows: NuitkaInventory["modules"],
  view: NuitkaModulesView,
): number[] | undefined => {
  if (
    view.module_names === undefined &&
    view.module_refs === undefined &&
    view.module_kinds === undefined
  )
    return undefined;
  if (
    view.module_names?.length === 0 ||
    view.module_refs?.length === 0 ||
    view.module_kinds?.length === 0
  )
    return [];
  const names =
    view.module_names === undefined ? undefined : new Set(view.module_names);
  const refs =
    view.module_refs === undefined ? undefined : new Set(view.module_refs);
  const kinds =
    view.module_kinds === undefined ? undefined : new Set(view.module_kinds);
  const selected = [];
  for (const [index, row] of rows.entries()) {
    if (refs !== undefined && !refs.has(row.module_ref)) continue;
    if (
      names !== undefined &&
      (row.module_name === null || !names.has(row.module_name))
    )
      continue;
    if (kinds !== undefined && !kinds.has(row.module_kind)) continue;
    selected.push(index);
  }
  return selected;
};

const nuitkaConstantIndices = (
  rows: NuitkaInventory["constants"],
  view: NuitkaConstantsView,
): number[] | undefined => {
  if (
    view.module_refs === undefined &&
    view.value_kinds === undefined &&
    view.decoded_statuses === undefined
  )
    return undefined;
  if (
    view.module_refs?.length === 0 ||
    view.value_kinds?.length === 0 ||
    view.decoded_statuses?.length === 0
  )
    return [];
  const refs =
    view.module_refs === undefined ? undefined : new Set(view.module_refs);
  const valueKinds =
    view.value_kinds === undefined ? undefined : new Set(view.value_kinds);
  const decoded =
    view.decoded_statuses === undefined
      ? undefined
      : new Set(view.decoded_statuses);
  const selected = [];
  for (const [index, row] of rows.entries()) {
    if (refs !== undefined && !refs.has(row.module_ref)) continue;
    if (valueKinds !== undefined && !valueKinds.has(row.value.value_kind))
      continue;
    if (decoded !== undefined && !decoded.has(row.decoded)) continue;
    selected.push(index);
  }
  return selected;
};

const inventoryCounts = (source: InventorySource): InventoryCounts => {
  if (source.counts !== undefined) return source.counts;
  const kinds = { file: 0, directory: 0, symlink: 0, slice: 0, metadata: 0 };
  const hashes = {
    verified: 0,
    mismatched: 0,
    unavailable: 0,
    "not-hashed": 0,
  };
  for (const occurrence of source.inventory.occurrences) {
    kinds[occurrence.entry_kind]++;
    if (occurrence.entry_kind === "file" || occurrence.entry_kind === "slice")
      hashes[occurrence.hash_status]++;
  }
  source.counts = Object.freeze({
    kinds: Object.freeze(kinds),
    hashes: Object.freeze(hashes),
  });
  return source.counts;
};

type OccurrenceView = Extract<
  z.output<typeof artifactInventoryViewRequestSchema>,
  { kind: "inventory"; collection: "occurrences" }
>;

/** Index authenticated facts only when an exact lookup is requested. */
const occurrenceIndices = (
  source: InventorySource,
  view: OccurrenceView,
): number[] | undefined => {
  const selectors = [
    view.occurrence_ids,
    view.logical_paths,
    view.entry_kinds,
    view.artifact_kinds,
    view.path_globs,
  ];
  if (selectors.every((selector) => selector === undefined)) return undefined;
  if (selectors.some((selector) => selector?.length === 0)) return [];
  const rows = source.inventory.occurrences;
  const paths = filterSet(view.logical_paths);
  const kinds = filterSet(view.entry_kinds);
  const artifactKinds = filterSet(view.artifact_kinds);
  const globs = view.path_globs?.map(compileInventoryPathGlob);
  const matches = (index: number) => {
    const row = rows[index]!;
    return (
      (paths === undefined || paths.has(row.logical_path)) &&
      (kinds === undefined || kinds.has(row.entry_kind)) &&
      (artifactKinds === undefined || artifactKinds.has(row.artifact_kind)) &&
      (globs === undefined ||
        (row.logical_path !== "." &&
          globs.some((glob) => glob(row.logical_path))))
    );
  };
  return exactCandidates(source, view)
    .filter(matches)
    .sort((left, right) => left - right);
};

const indicesForValues = <Value>(
  values: readonly Value[] | undefined,
  index: ReadonlyMap<Value, number | readonly number[]>,
): number[] => [...new Set(values)].flatMap((value) => index.get(value) ?? []);

/** Narrow by the most selective exact index; remaining selectors filter. */
const exactCandidates = (
  source: InventorySource,
  view: OccurrenceView,
): number[] => {
  const rows = source.inventory.occurrences;
  if (
    view.occurrence_ids === undefined &&
    view.logical_paths === undefined &&
    view.entry_kinds === undefined
  )
    return rows.map((_, index) => index);
  if (source.index === undefined) {
    const byId = new Map<string, number>();
    const byPath = new Map<string, number[]>();
    const byKind = new Map<ArtifactOccurrence["entry_kind"], number[]>();
    for (const [index, row] of rows.entries()) {
      byId.set(row.occurrence_id, index);
      appendToMapList(byPath, row.logical_path, index);
      appendToMapList(byKind, row.entry_kind, index);
    }
    source.index = { byId, byPath, byKind };
  }
  const lookup = source.index;
  if (view.occurrence_ids !== undefined)
    return indicesForValues(view.occurrence_ids, lookup.byId);
  if (view.logical_paths !== undefined)
    return indicesForValues(view.logical_paths, lookup.byPath);
  return indicesForValues(view.entry_kinds, lookup.byKind);
};

const nodeIndices = (
  source: InventorySource,
  ids: string[] | undefined,
): number[] | undefined => {
  if (ids === undefined) return undefined;
  if (ids.length === 0) return [];
  const byId = (source.nodeIndex ??= new Map(
    source.inventory.nodes.map((row, index) => [row.artifact_id, index]),
  ));
  return indicesForValues(ids, byId).sort((left, right) => left - right);
};

const selectFields = <Row extends object>(
  row: Row,
  fields: (keyof Row)[] | undefined,
): Partial<Row> => {
  if (fields === undefined) return row;
  const selected: Partial<Row> = {};
  for (const field of fields) {
    const value = row[field];
    if (value !== undefined) selected[field] = value;
  }
  return selected;
};

/** Parent linkage and content identity survive even an explicitly empty field set. */
const selectOccurrenceFields = (
  row: ArtifactOccurrence,
  fields: OccurrenceView["fields"],
) =>
  fields === undefined
    ? row
    : {
        ...selectFields(row, fields),
        ...(fields.includes("relationship_coverage")
          ? {
              relationship_coverage:
                artifactOccurrenceRelationshipCoverage(row),
            }
          : {}),
        occurrence_id: row.occurrence_id,
        artifact_id: row.artifact_id,
        parent_occurrence_id: row.parent_occurrence_id,
      };
