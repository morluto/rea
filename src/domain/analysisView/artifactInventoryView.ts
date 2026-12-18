import { completeSummaryView, selectedReportView } from "./analysisViewBase.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import {
  analysisViewInputError,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { appendToMapList } from "../appendToMapList.js";
import { partitionPoint } from "../../kernel/partitionPoint.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import {
  artifactGraphManifestSchema,
  artifactInventoryCoverageSchema,
  artifactNodeSchema,
  artifactOccurrenceSchema,
  artifactOccurrenceRelationshipCoverage,
  artifactRootOccurrence,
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
import type { AnalysisError } from "../analysisErrorBase.js";
import { sortedPrefix, uniqueSorted } from "../canonicalOrdering.js";
import { err, ok, type Result } from "../result.js";
import {
  validateArtifactInventorySubject,
  parseArtifactInspectionInventoryResultSteps,
  parseArtifactInventoryResultSteps,
  ArtifactInventoryValidationError,
  type InventorySet,
} from "../artifactInventoryEvidence.js";
import type { ArtifactInspectionResult } from "../artifactInspection.js";
import {
  matchingViewFields,
  selectViewRows,
  selectViewRowsSteps,
} from "./selectViewRows.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
  selectByteBoundedViewRowsSteps,
} from "./byteBoundedViewRows.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  assertOwnedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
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

const FORMAT_RECORD_HEADER_TOTALS: Readonly<
  Partial<Record<string, (metadata: ArtifactFormatMetadata) => number | null>>
> = {
  "systemd-journal": (metadata) =>
    metadata.kind === "systemd-journal" ? metadata.object_count : null,
};

const INVENTORY_SOURCE_REQUIRED =
  "Inventory views require inventory_artifact or inspect_artifact Evidence.";

export interface FormatRecordPageSource {
  readonly format: string;
  readonly sha256: string;
  readonly total: number;
}

export const formatRecordPageSource = (
  parent: AnalysisViewParent,
): Result<FormatRecordPageSource, AnalysisError> => {
  const operation = parent.operation;
  if (operation !== "inventory_artifact" && operation !== "inspect_artifact")
    return invalidInventorySource(INVENTORY_SOURCE_REQUIRED);
  const parsed = finishInventoryProjection(parseSourceSteps(parent));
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
    return invalidAnalysisView(
      `format_record_headers pages per-record headers of a root artifact that retains them; ${manifest.root_format} inventory declares none.`,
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

const invalidInventorySource = (message: string) =>
  err(
    analysisViewInputError([
      { path: ["source"], reason: "invalid_value", message },
    ]),
  );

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
  byId?: ReadonlyMap<string, number>;
  byKind?: ReadonlyMap<ArtifactOccurrence["entry_kind"], readonly number[]>;
  counts?: InventoryCounts;
  lastOrderedOccurrences?: {
    readonly key: string;
    readonly candidateIndices: readonly number[];
    readonly total: number;
  };
}

const checkedSources = new WeakMap<
  object,
  { readonly operation: string; readonly source: InventorySource }
>();

function* parseSourceSteps(
  parent: AnalysisViewParent,
): Generator<void, Result<InventorySource, AnalysisError>> {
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
  const parsed = yield* parseSourceUncached(parent);
  if (parsed.ok && reusable)
    checkedSources.set(key, {
      operation: parent.operation,
      source: parsed.value,
    });
  return parsed;
}

function* parseSourceUncached(
  parent: AnalysisViewParent,
): Generator<void, Result<InventorySource, AnalysisError>> {
  try {
    const { normalizedResult, subject, operation } = parent;
    const source =
      operation === "inventory_artifact"
        ? {
            inventory: yield* parseArtifactInventoryResultSteps(
              normalizedResult,
              subject,
            ),
            evidenceIds: [],
            inspection: null,
          }
        : yield* parseArtifactInspectionInventoryResultSteps(
            normalizedResult,
            subject,
          );
    const rootMetadata =
      artifactRootOccurrence(source.inventory)?.format_metadata ?? null;
    return ok({ ...source, rootMetadata });
  } catch (cause: unknown) {
    return sourceFailure(parent.normalizedResult, cause);
  }
}

const sourceFailure = (
  input: unknown,
  cause: unknown,
): Result<never, AnalysisError> => {
  if (cause instanceof z.ZodError)
    return err(analysisViewResultInputError(input, cause));
  if (!(cause instanceof ArtifactInventoryValidationError)) throw cause;
  return invalidInventorySource(cause.message);
};

const finishInventoryProjection = <Value>(
  steps: Generator<void, Value>,
): Value => {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export const projectArtifactInventoryView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) =>
  finishInventoryProjection(
    projectArtifactInventoryViewSteps(parent, view, false),
  );

export function* prepareArtifactInventoryProjector(
  parent: AnalysisViewParent,
  view:
    | z.output<typeof artifactInventoryViewRequestSchema>
    | SummaryAnalysisView,
): Generator<
  void,
  (() => ReturnType<typeof projectArtifactInventoryView>) | undefined
> {
  if (
    parent.operation !== "inventory_artifact" &&
    parent.operation !== "inspect_artifact"
  )
    return undefined;
  const result = yield* projectArtifactInventoryViewSteps(parent, view, true);
  return () => result;
}

function* projectArtifactInventoryViewSteps(
  parent: AnalysisViewParent,
  view: AdmittedView,
  cooperative: boolean,
) {
  const operation = parent.operation;
  if (operation !== "inventory_artifact" && operation !== "inspect_artifact")
    return invalidInventorySource(INVENTORY_SOURCE_REQUIRED);
  if (view.kind !== "summary" && view.kind !== "inventory")
    return invalidAnalysisView(
      "Artifact Evidence supports summary and inventory views.",
    );
  assertOwnedView<
    SummaryAnalysisView | z.output<typeof artifactInventoryViewRequestSchema>
  >(view, "summary", "inventory");
  const parsed = yield* parseSourceSteps(parent);
  if (!parsed.ok) return parsed;
  const source = parsed.value;
  const { inventory, inspection, rootMetadata } = source;
  const evidenceIds =
    inspection === null ? [parent.evidenceId] : source.evidenceIds;
  const sourceCoverage = { source_coverage: inventory.coverage };
  const includeHashCounts =
    view.kind === "inventory" ||
    inventory.manifest.root_format === "godot-pck" ||
    inventory.manifest.root_format === "qt-rcc" ||
    inventory.manifest.root_format === "unityfs" ||
    inventory.manifest.root_format === "wxapkg" ||
    inventory.manifest.root_format === "jimage" ||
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
    inventory.manifest.root_format === "amiga-hunk" ||
    inventory.manifest.root_format === "bflt" ||
    inventory.manifest.root_format === "esp-flash-image" ||
    inventory.manifest.root_format === "fit" ||
    inventory.manifest.root_format === "swf" ||
    inventory.manifest.root_format === "mcuboot" ||
    inventory.manifest.root_format === "game-boy-rom" ||
    inventory.manifest.root_format === "gba-rom" ||
    inventory.manifest.root_format === "nds" ||
    inventory.manifest.root_format === "renpy-archive" ||
    inventory.manifest.root_format === "anvil-region" ||
    inventory.manifest.root_format === "lua-bytecode" ||
    inventory.manifest.root_format === "mega-drive-rom" ||
    inventory.manifest.root_format === "n64-rom" ||
    inventory.manifest.root_format === "psx-exe" ||
    inventory.manifest.root_format === "qualcomm-mbn" ||
    inventory.manifest.root_format === "apple-img4" ||
    inventory.manifest.root_format === "apple-pef" ||
    inventory.manifest.root_format === "mql-program" ||
    inventory.manifest.root_format === "esp8266-image" ||
    inventory.manifest.root_format === "android-ota-payload" ||
    inventory.manifest.root_format === "android-vbmeta" ||
    inventory.manifest.root_format === "android-dtbo" ||
    inventory.manifest.root_format === "android-sparse-image" ||
    inventory.manifest.root_format === "ubi-image" ||
    inventory.manifest.root_format === "windows-prefetch" ||
    inventory.manifest.root_format === "romfs" ||
    inventory.manifest.root_format === "ext4" ||
    inventory.manifest.root_format === "erofs";
  const counts = yield* inventoryCountSteps(source);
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
    return completeSummaryView(
      shared,
      view,
      {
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
      examined,
    );
  }
  const pageDetails = {
    manifest: inventory.manifest,
    inventory_evidence_ids: [...evidenceIds],
    source_complete: inventory.complete,
    ...sourceCoverage,
  };
  const pageContext = {
    kind: "inventory" as const,
    view,
    ...pageDetails,
    ...shared,
  };
  const inventoryPage = <Items extends readonly unknown[]>(
    page: { rows: Items; total: number; byte_limited?: boolean },
    matchingTotal = page.total,
  ) =>
    selectedReportView(
      shared,
      view,
      {
        ...pageDetails,
        ...(page.byte_limited ? { byte_limited: true as const } : {}),
      },
      { rows: page.rows, total: matchingTotal },
    );
  if (view.collection === "format_record_headers") {
    const page = parent.formatRecordPage;
    if (page === undefined)
      return invalidAnalysisView(
        "format_record_headers pages are read from the inventoried root file; this source cannot reopen it.",
      );
    return inventoryPage({ rows: [...page.items], total: page.total });
  }
  const owner = byteBoundedItemsPageOwner(
    parent.evidenceId,
    view.collection,
    pageContext,
  );
  const deliverRows = function* <Source, Row>(
    rows: readonly Source[],
    project: (row: Source) => Row,
    candidateIndices?: readonly number[],
    matches?: (row: Source) => boolean,
    matchingTotal?: number,
  ) {
    const selection = { matches, project, candidateIndices };
    const interruptible = cooperative && matches !== undefined;
    const page = interruptible
      ? yield* selectByteBoundedViewRowsSteps(
          rows,
          view,
          selection,
          owner,
          INVENTORY_OCCURRENCE_CHECKPOINT_ROWS,
        )
      : selectByteBoundedViewRows(rows, view, selection, owner);
    if (interruptible) yield;
    if (page.ok) return inventoryPage(page.value, matchingTotal);
    const single = { ...view, limit: 1 };
    const fallback = interruptible
      ? yield* selectViewRowsSteps(
          rows,
          single,
          matches,
          project,
          candidateIndices,
          INVENTORY_OCCURRENCE_CHECKPOINT_ROWS,
        )
      : selectViewRows(rows, single, matches, project, candidateIndices);
    if (interruptible) yield;
    return inventoryPage(fallback, matchingTotal);
  };
  if (view.collection === "occurrences") {
    const selection = yield* occurrenceSelectionSteps(
      source,
      view,
      cooperative,
    );
    const { fields } = view;
    return yield* deliverRows(
      inventory.occurrences,
      (row) => selectOccurrenceFields(row, fields),
      selection.candidateIndices,
      selection.matches,
      selection.total,
    );
  }
  if (view.collection === "nodes") {
    const { fields } = view;
    return yield* deliverRows(
      inventory.nodes,
      (row) =>
        fields === undefined
          ? row
          : { ...selectFields(row, fields), artifact_id: row.artifact_id },
      nodeIndices(source, view.artifact_ids),
    );
  }
  if (
    view.collection === "nuitka_modules" ||
    view.collection === "nuitka_constants"
  ) {
    const nuitka = inventory.nuitka;
    if (nuitka === undefined)
      return invalidAnalysisView(
        `${view.collection} requires Evidence with retained Nuitka inventory facts.`,
      );
    if (view.collection === "nuitka_modules") {
      const rows = nuitka.modules;
      const { fields } = view;
      return yield* deliverRows(
        rows,
        (row) =>
          fields === undefined
            ? row
            : {
                ...selectFields(row, fields),
                module_ref: row.module_ref,
                owner_occurrence_id: row.owner_occurrence_id,
              },
        nuitkaModuleIndices(rows, view),
      );
    }
    const rows = nuitka.constants;
    const { fields } = view;
    return yield* deliverRows(
      rows,
      (row) =>
        fields === undefined
          ? row
          : {
              ...selectFields(row, fields),
              module_ref: row.module_ref,
              index: row.index,
            },
      nuitkaConstantIndices(rows, view),
    );
  }
  return yield* view.collection === "edges"
    ? deliverRows(inventory.edges, (row) => row)
    : deliverRows(inventory.integrityContradictions, (row) => row);
}

const sizeOrder = (
  rows: readonly ArtifactOccurrence[],
  selected: number[] | undefined,
  { field, direction }: NonNullable<OccurrenceView["order_by"]>,
  total: number,
  { offset, limit }: OccurrenceView,
): number[] => {
  if (offset >= total) return [];
  const end = Math.min(total, offset + limit);
  const sign = direction === "ascending" ? 1 : -1;
  const compare = (left: number, right: number) => {
    const a = rows[left]![field];
    const b = rows[right]![field];
    if (a === b) return left - right;
    if (a === null) return 1;
    if (b === null) return -1;
    return (a - b) * sign;
  };
  return end === 1 || end <= total / 4
    ? sortedPrefix(selected ?? rows.keys(), end, compare)
    : (selected ?? rows.map((_, index) => index)).sort(compare);
};

type NuitkaModulesView = Extract<
  z.output<typeof artifactInventoryViewRequestSchema>,
  { kind: "inventory"; collection: "nuitka_modules" }
>;
type NuitkaConstantsView = Extract<
  z.output<typeof artifactInventoryViewRequestSchema>,
  { kind: "inventory"; collection: "nuitka_constants" }
>;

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

function* inventoryCountSteps(
  source: InventorySource,
): Generator<void, InventoryCounts> {
  if (source.counts !== undefined) return source.counts;
  const kinds = { file: 0, directory: 0, symlink: 0, slice: 0, metadata: 0 };
  const hashes = {
    verified: 0,
    mismatched: 0,
    unavailable: 0,
    "not-hashed": 0,
  };
  for (const [index, occurrence] of source.inventory.occurrences.entries()) {
    if (index > 0 && index % INVENTORY_OCCURRENCE_CHECKPOINT_ROWS === 0) yield;
    kinds[occurrence.entry_kind]++;
    if (occurrence.entry_kind === "file" || occurrence.entry_kind === "slice")
      hashes[occurrence.hash_status]++;
  }
  yield;
  source.counts = Object.freeze({
    kinds: Object.freeze(kinds),
    hashes: Object.freeze(hashes),
  });
  return source.counts;
}

type OccurrenceView = Extract<
  z.output<typeof artifactInventoryViewRequestSchema>,
  { kind: "inventory"; collection: "occurrences" }
>;

const INVENTORY_OCCURRENCE_CHECKPOINT_ROWS = 512;

function* occurrenceSelectionSteps(
  source: InventorySource,
  view: OccurrenceView,
  cooperative: boolean,
): Generator<
  void,
  {
    readonly candidateIndices?: readonly number[];
    readonly matches?: (row: ArtifactOccurrence) => boolean;
    readonly total?: number;
  }
> {
  const selectors = [
    view.occurrence_ids,
    view.logical_paths,
    view.entry_kinds,
    view.artifact_kinds,
    view.path_globs,
  ];
  const order = view.order_by;
  const key =
    order === undefined
      ? undefined
      : sha256Hex(JSON.stringify([selectors, order.field, order.direction]));
  const cached = source.lastOrderedOccurrences;
  if (
    cached !== undefined &&
    cached.key === key &&
    (view.offset >= cached.total ||
      cached.candidateIndices.length >=
        Math.min(cached.total, view.offset + view.limit))
  ) {
    if (cooperative) yield;
    return cached;
  }
  const selected = yield* matchingOccurrenceSteps(
    source,
    view,
    selectors,
    cooperative,
  );
  if (cooperative) yield;
  if (order === undefined || key === undefined) return selected;
  const rows = source.inventory.occurrences;
  const total = selected.candidateIndices?.length ?? rows.length;
  const candidateIndices = sizeOrder(
    rows,
    selected.candidateIndices,
    order,
    total,
    view,
  );
  if (cooperative) yield;
  const ranked = { key, candidateIndices, total };
  source.lastOrderedOccurrences = ranked;
  return ranked;
}

function* matchingOccurrenceSteps(
  source: InventorySource,
  view: OccurrenceView,
  selectors: readonly (readonly string[] | undefined)[],
  cooperative: boolean,
): Generator<
  void,
  {
    readonly candidateIndices?: number[];
    readonly matches?: (row: ArtifactOccurrence) => boolean;
  }
> {
  if (selectors.every((selector) => selector === undefined)) return {};
  if (selectors.some((selector) => selector?.length === 0))
    return { candidateIndices: [] };
  const rows = source.inventory.occurrences;
  const matchesFields = matchingViewFields<ArtifactOccurrence>([
    ["logical_path", view.logical_paths],
    ["entry_kind", view.entry_kinds],
    ["artifact_kind", view.artifact_kinds],
  ]);
  const globs = view.path_globs?.map(compileInventoryPathGlob);
  const matches = (row: ArtifactOccurrence) =>
    matchesFields?.(row) !== false &&
    (globs === undefined ||
      (row.logical_path !== "." &&
        globs.some((glob) => glob(row.logical_path))));
  const exact = exactCandidates(source, view);
  if (exact === undefined && view.order_by === undefined) return { matches };
  const candidateIndices: number[] = [];
  let examined = 0;
  for (const index of exact ?? rows.keys()) {
    if (matches(rows[index]!)) candidateIndices.push(index);
    if (cooperative && ++examined % INVENTORY_OCCURRENCE_CHECKPOINT_ROWS === 0)
      yield;
  }
  if (view.order_by === undefined)
    candidateIndices.sort((left, right) => left - right);
  return { candidateIndices };
}

const indicesForValues = <Value>(
  values: readonly Value[],
  index: ReadonlyMap<Value, number | readonly number[]>,
): readonly number[] => {
  const targets = new Set(values);
  const indices: number[] = [];
  for (const value of targets) {
    const matches = index.get(value);
    if (matches === undefined) continue;
    if (typeof matches === "number") indices.push(matches);
    else if (targets.size === 1) return matches;
    else for (const ordinal of matches) indices.push(ordinal);
  }
  return indices;
};

const identityIndex = <Row>(
  rows: readonly Row[],
  identity: (row: Row) => string,
): ReadonlyMap<string, number> => {
  const lookup = new Map<string, number>();
  for (let index = 0; index < rows.length; index++)
    lookup.set(identity(rows[index]!), index);
  return lookup;
};

const occurrenceKindGroups = (
  rows: readonly ArtifactOccurrence[],
): ReadonlyMap<ArtifactOccurrence["entry_kind"], readonly number[]> => {
  const lookup = new Map<ArtifactOccurrence["entry_kind"], number[]>();
  for (let index = 0; index < rows.length; index++)
    appendToMapList(lookup, rows[index]!.entry_kind, index);
  return lookup;
};

const indicesForOrderedValues = <Key extends string>(
  rows: readonly Readonly<Record<Key, string>>[],
  key: Key,
  values: readonly string[],
): number[] => {
  const targets = new Set(values);
  const indices: number[] = [];
  if (targets.size * Math.ceil(Math.log2(rows.length + 1)) >= rows.length) {
    for (let index = 0; index < rows.length; index++)
      if (targets.has(rows[index]![key])) indices.push(index);
    return indices;
  }
  for (const value of targets) {
    const start = partitionPoint(
      rows.length,
      (index) => compareUnicodeCodePoints(rows[index]![key], value) < 0,
    );
    for (let index = start; rows[index]?.[key] === value; index++)
      indices.push(index);
  }
  return indices;
};

const exactCandidates = (
  source: InventorySource,
  view: OccurrenceView,
): readonly number[] | undefined => {
  const rows = source.inventory.occurrences;
  if (view.occurrence_ids !== undefined) {
    source.byId ??= identityIndex(rows, (row) => row.occurrence_id);
    return indicesForValues(view.occurrence_ids, source.byId);
  }
  if (view.logical_paths !== undefined)
    return indicesForOrderedValues(rows, "logical_path", view.logical_paths);
  if (view.entry_kinds !== undefined) {
    source.byKind ??= occurrenceKindGroups(rows);
    return indicesForValues(view.entry_kinds, source.byKind);
  }
  return undefined;
};

const nodeIndices = (
  source: InventorySource,
  ids: string[] | undefined,
): number[] | undefined => {
  if (ids === undefined) return undefined;
  if (ids.length === 0) return [];
  return indicesForOrderedValues(
    source.inventory.nodes,
    "artifact_id",
    ids,
  ).sort((left, right) => left - right);
};

const selectFields = <Row extends object>(
  row: Row,
  fields: readonly (keyof Row)[],
): Partial<Row> => {
  const selected: Partial<Row> = {};
  for (const field of fields) {
    const value = row[field];
    if (value !== undefined) selected[field] = value;
  }
  return selected;
};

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
