import { appendToMapList } from "../domain/appendToMapList.js";
import {
  hasVisibleNonMapPrefix,
  mayHaveSourceMapPrefix,
  mayHaveSourceMapText,
} from "../domain/sourceMapPrefix.js";
import {
  RELEASE_EXPOSURE_AUDIT_OPERATION as OPERATION,
  releaseExposureFailure,
} from "./releaseExposure/releaseExposureFailures.js";
import type { Dirent } from "node:fs";
import { lstat, mkdtemp, opendir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type {
  ReleaseExposurePort,
  ReleaseExposureScanVisitor,
  ReleaseExposureTextVisitor,
} from "../ports/releaseExposure/ReleaseExposurePort.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import {
  BoundedListCollector,
  boundedList,
  type BoundedList,
} from "../domain/boundedList.js";
import {
  ArtifactReaderFailure,
  type ArtifactEntry,
  type ArtifactReader,
  ArtifactResourceScope,
  DirectoryArtifactReader,
  type ArtifactCleanupAttempt,
  type ArtifactResourceOwner,
  artifactFilePrimaryFacts,
  readStableArtifact,
  withStableArtifactHandle,
  type StableArtifactHandle,
  closeArtifactScope,
  readerIntegrityFailure,
  hashStableRootArtifactHandle,
  createAsarHeaderSignatureProbe,
} from "../resources/index.js";
import {
  asReadFailure,
  fitAllowance,
  overAllowance,
  readDiskMember,
  readSpan,
  readStreamBounded,
  rethrowReadFailure,
  withMemberDescriptor,
  type ExpectedMemberDigest,
  type MemberRead,
} from "./releaseExposure/memberIo.js";
import {
  decodeMemberText,
  declaresTextEncoding,
  type MemberText,
} from "./releaseExposure/memberTextDecoding.js";
import {
  asPackageFormat,
  EXTRACTABLE,
  hasCompanionName,
  isJavaScriptSourceMapName,
  isSourceMap,
  isText,
  NATIVE,
  peHeaderState,
  sniffNativeFormat,
  targetKind,
  type PackageFormat,
  type PeHeaderState,
} from "./releaseExposure/memberClassification.js";
import { nodeShebang } from "./releaseExposure/nodeShebang.js";
import {
  diskPath,
  entryPath,
  isInsideSquashfs,
  packageAncestor,
  type InventoryOccurrence,
} from "./releaseExposure/occurrencePaths.js";
import {
  isSourceMapJsonObject,
  mapText,
  namedMapReference,
  parsesAsSourceMap,
  type SourceMapReference,
} from "./releaseExposure/sourceMapDetection.js";
import { ArtifactEmbeddedFormatProbes } from "./ArtifactEmbeddedFormatProbes.js";
import {
  DEFAULT_ASAR_HEADER_ADMISSION,
  type AsarHeaderAdmission,
} from "../config/asarHeaderAdmission.js";
import { ArtifactTraversalObservation } from "./ArtifactTraversalObservation.js";
import { classifyEmbeddedExecutablePackage } from "./inventory/classify.js";
import { withArtifactInventoryMembersInScope } from "./inventory/ArtifactInventory.js";
import type { ArtifactInventoryMemberAccess } from "./inventory/types.js";
import { createArtifactReader } from "./createArtifactReader.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  cancelledBy,
  isAborted,
} from "../domain/analysisErrorCore.js";
import type {
  ArtifactInventoryResult,
  ArtifactOccurrence,
} from "../domain/artifactGraph.js";
import {
  inspectPeCodeViewFromBuffer,
  inspectPeCodeViewFromReader,
} from "../domain/binaryTarget.js";
import { logicalPathNfc } from "../domain/artifactIdentity.js";
import { observeMzWindowsHeader } from "../domain/dosMz.js";
import { evidenceSubjectFormatSchema } from "../domain/evidenceSubject.js";
import { RELEASE_EXPOSURE_PROVIDER } from "../domain/investigationProviders.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { runOwned } from "../providers/runOwned.js";
import { jsonValueSchema } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  PACKAGED_NATIVE_IMAGES,
  RELEASE_EXPOSURE_FILE_BYTES,
  MAX_RELEASE_EXPOSURE_INVENTORY_BYTES,
  MAX_RELEASE_EXPOSURE_INVENTORY_ENTRIES,
  MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES,
  MAX_RELEASE_EXPOSURE_PACKAGED_PE_BYTES,
  MAX_RELEASE_EXPOSURE_PACKAGED_PE_READS,
  MAX_RELEASE_EXPOSURE_SAMPLES,
  MAX_RELEASE_EXPOSURE_MAP_TARGET_BYTES,
  MAX_RELEASE_EXPOSURE_SCRIPT_TARGET_BYTES,
  MAX_RELEASE_EXPOSURE_SOURCE_MAP_BYTES,
  MAX_RELEASE_EXPOSURE_SOURCE_MAPS,
  MAX_RELEASE_EXPOSURE_TEXT_BYTES,
  MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES,
  type ReleaseExposurePdbPathBytes,
  type ReleaseExposureScan,
} from "../domain/releaseExposure.js";
import { OwnedDirectoryHandle } from "../filesystem/OwnedDirectoryHandle.js";
import { appendCallerPath } from "../filesystem/callerPath.js";
import {
  hasScheme,
  htmlUrlText,
  decodeInlineDataUrl,
  stripQueryAndFragment,
} from "../domain/artifactPathSyntax.js";
import { inspectSourceMapSourceContent } from "../domain/sourceMapFormat.js";
import { htmlArtifactReferences } from "../domain/javascript/htmlArtifactReferences.js";
import { parseJavaScriptSource } from "../domain/javascript/javascriptSourceParser.js";
import { addSourceMapDirectives } from "../domain/javascript/javascriptStaticAnalysisCalls.js";
import { createJavaScriptAnalysisAccumulator } from "../domain/javascript/javascriptStaticAnalysisState.js";

const SIBLING_LIST_LIMIT = 4096;
const CONTAINER_LIST_LIMIT = 4096;
const OPEN_CONTAINER_LIMIT = 8;
const EMBEDDED_PROBE_LIMIT = 8;
const PDB_READ_LIMIT = 4;
const LIMITATION_CAP = 8;
const LIMITATIONS_SUBJECT = "limitations";

const boundedLimitations = (
  scan: Pick<ReleaseExposureScan, "omitted">,
  limitations: BoundedList<string>,
): Pick<ReleaseExposureScan, "limitations" | "omitted"> => ({
  limitations: limitations.items,
  omitted: [
    ...scan.omitted.filter(({ subject }) => subject !== LIMITATIONS_SUBJECT),
    ...(limitations.omitted > 0
      ? [
          {
            subject: LIMITATIONS_SUBJECT,
            count: limitations.omitted,
            reason: `Only the first ${String(LIMITATION_CAP)} scan limitations are retained; the count includes repeated reports.`,
          },
        ]
      : []),
  ],
});

const prependLimitations = (
  scan: ReleaseExposureScan,
  leading: readonly string[],
): ReleaseExposureScan => ({
  ...scan,
  ...boundedLimitations(
    scan,
    boundedList(
      [...leading, ...scan.limitations],
      LIMITATION_CAP,
      scan.omitted.find(({ subject }) => subject === LIMITATIONS_SUBJECT)
        ?.count ?? 0,
    ),
  ),
});
const SCAN_INTERRUPTED =
  "The member scan stopped on unfinished cleanup. Members it did not reach are unknown.";
const SCAN_CANCELLED =
  "The member scan was cancelled. Members it did not reach are unknown.";
const PE_MEMBER_NAME = /\.(?:dll|exe|sys)$/iu;
const JAVASCRIPT_MEMBER_NAME = /\.(?:[cm]?[jt]s|[jt]sx)$/iu;
const SCRIPT_PAGE_NAME = /\.(?:html?|svg)$/iu;

type NativeFormat = "elf" | "mach-o" | "mach-o-universal" | "pe";

type ReadMember = (budget: number) => Promise<MemberRead>;

interface OpenContainer {
  readonly path: string;
  readonly reader: ArtifactReader;
  unverifiedSha256: string | undefined;
  listing: ContainerListing | null;
}

interface ContainerListing {
  readonly entries: readonly ArtifactEntry[];
  readonly byPath: ReadonlyMap<string, readonly ArtifactEntry[]>;
}

export class ReleaseExposureReader implements ReleaseExposurePort {
  readonly identity = RELEASE_EXPOSURE_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  /**
   * @param asarHeaderAdmission The shared ASAR header/index admission the
   * composition resolved from REA_ASAR_MAX_HEADER_BYTES and the runtime
   * asar.max_header_bytes setting; read on each use, so a runtime change
   * applies to the next audit.
   */
  constructor(
    private readonly asarHeaderAdmission: AsarHeaderAdmission = DEFAULT_ASAR_HEADER_ADMISSION,
  ) {}

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      RELEASE_EXPOSURE_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: { readonly path: string; readonly max_file_bytes?: number },
    options: ExecutionOptions | undefined,
    visitText: ReleaseExposureTextVisitor,
    visitInterruptedScan?: ReleaseExposureScanVisitor,
  ): Promise<Result<ReleaseExposureScan, AnalysisError>> {
    const maxFileBytes =
      input.max_file_bytes ?? RELEASE_EXPOSURE_FILE_BYTES.default_value;
    const context: ScanContext = {
      signal: options?.signal,
      resources: this.#resources,
      maxFileBytes,
      asarHeaderAdmission: this.asarHeaderAdmission,
      visitText,
      visitInterruptedScan,
      siblingCleanup: [],
    };
    try {
      return await this.#resources.run(async () => {
        if (isAborted(options?.signal))
          throw cancelledBy(OPERATION, options.signal);
        const info = await lstat(input.path);
        if (info.isSymbolicLink())
          throw new AnalysisInputError(OPERATION, undefined, [
            {
              path: ["path"],
              reason: "invalid_format",
              message: `Selected artifact is a symlink: ${input.path}.`,
            },
          ]);
        if (info.isDirectory())
          return ok(await scanDirectory(input.path, context));
        return ok(await scanFile(input.path, context));
      });
    } catch (cause) {
      return err(releaseExposureFailure(cause, input.path, maxFileBytes));
    }
  }
}

const scanDirectory = async (
  path: string,
  context: ScanContext,
): Promise<ReleaseExposureScan> =>
  withArtifactInventoryMembersInScope(
    path,
    {
      acquisitionLimits: {
        maximumEntries: MAX_RELEASE_EXPOSURE_INVENTORY_ENTRIES,
        maximumBytes: MAX_RELEASE_EXPOSURE_INVENTORY_BYTES,
      },
      integrity: "record-and-continue",
      resourceScope: context.resources,
      signal: context.signal,
      selectedPath: path,
      asarHeaderAdmission: context.asarHeaderAdmission,
    },
    (inventory, inventoryMembers) =>
      consumeInventory({
        ...context,
        path,
        directory: true,
        sha256: null,
        subjectSha256: inventory.manifest.root_sha256,
        snapshot: null,
        inventory,
        inventoryMembers,
      }),
  );

type FileInventoryPhase = "opening" | "admitted" | "consuming";

const rethrowFileInventoryFailure = (
  cause: unknown,
  phase: FileInventoryPhase,
): void => {
  if (phase === "consuming") throw cause;
  rethrowReadFailure(cause, "container-identity");
  if (cause instanceof ArtifactReaderFailure && cause.admission !== undefined)
    throw cause;
  if (phase === "admitted") return;
  if (
    !(cause instanceof ArtifactReaderFailure) ||
    cause.reason === "path" ||
    cause.reason === "io" ||
    (cause.reason === "limit" && cause.boundary === "file-size")
  )
    throw cause;
};

const scanFile = async (
  path: string,
  context: ScanContext,
): Promise<ReleaseExposureScan> => {
  let phase: FileInventoryPhase = "opening";
  try {
    return await withArtifactInventoryMembersInScope(
      path,
      {
        acquisitionLimits: {
          maximumEntries: MAX_RELEASE_EXPOSURE_INVENTORY_ENTRIES,
          maximumBytes: MAX_RELEASE_EXPOSURE_INVENTORY_BYTES,
        },
        integrity: "record-and-continue",
        resourceScope: context.resources,
        signal: context.signal,
        selectedPath: path,
        asarHeaderAdmission: context.asarHeaderAdmission,
        maxRootFileBytes: context.maxFileBytes,
        retainRootSource: true,
        onRootAdmitted: () => {
          phase = "admitted";
        },
      },
      async (inventory, inventoryMembers) => {
        phase = "consuming";
        const rawReadRoot = inventoryMembers.readRootBytes;
        const canStreamRoot =
          rawReadRoot !== undefined &&
          inventoryMembers.readRootRange !== undefined &&
          inventoryMembers.rootSize !== undefined;
        let cachedRootBytes: Promise<Buffer> | undefined;
        const members: ArtifactInventoryMemberAccess = canStreamRoot
          ? {
              ...inventoryMembers,
              readRootBytes: (maximumBytes, readSignal) =>
                (cachedRootBytes ??= rawReadRoot(maximumBytes, readSignal)),
            }
          : inventoryMembers;
        const snapshot = canStreamRoot
          ? null
          : (
              await readStableArtifact(
                path,
                context.maxFileBytes,
                context.signal,
                undefined,
                context.resources,
              )
            ).bytes;
        const sha256 = inventory.manifest.root_sha256;
        return consumeInventory({
          ...context,
          path,
          directory: false,
          sha256,
          subjectSha256: sha256,
          snapshot,
          inventory,
          inventoryMembers: members,
        });
      },
    );
  } catch (cause) {
    rethrowFileInventoryFailure(cause, phase);
  }
  const snapshot = await readStableArtifact(
    path,
    context.maxFileBytes,
    context.signal,
    undefined,
    context.resources,
  );
  const scanned = await consumeInventory({
    ...context,
    path,
    directory: false,
    sha256: snapshot.sha256,
    subjectSha256: snapshot.sha256,
    snapshot: snapshot.bytes,
    inventory: undefined,
  });
  return {
    ...prependLimitations(scanned, [
      "Artifact inventory did not complete. Member coverage is unknown.",
    ]),
    coverage: "unknown",
  };
};

interface ScanContext {
  readonly signal: AbortSignal | undefined;
  readonly resources: ArtifactResourceScope;
  readonly maxFileBytes: number;
  readonly asarHeaderAdmission: AsarHeaderAdmission;
  readonly visitText: ReleaseExposureTextVisitor;
  readonly visitInterruptedScan: ReleaseExposureScanVisitor | undefined;
  readonly siblingCleanup: Extract<
    ArtifactCleanupAttempt,
    { kind: "failed" }
  >[];
}

interface ConsumeInput extends ScanContext {
  readonly path: string;
  readonly directory: boolean;
  readonly sha256: string | null;
  readonly subjectSha256: string;
  readonly snapshot: Buffer | null;
  readonly inventory: ArtifactInventoryResult | undefined;
  readonly inventoryMembers?: ArtifactInventoryMemberAccess | undefined;
}

const consumeInventory = async (
  input: ConsumeInput,
): Promise<ReleaseExposureScan> => {
  const containers = new Map<string, OpenContainer>();
  const progress: ScanProgress = {};
  let completed: ReleaseExposureScan | undefined;
  const finalized = await runOwned(
    async () => {
      try {
        return ok(await scanOccurrences(input, containers, progress));
      } catch (cause) {
        return err(
          releaseExposureFailure(cause, input.path, input.maxFileBytes),
        );
      }
    },
    {
      providerId: RELEASE_EXPOSURE_PROVIDER.id,
      operation: OPERATION,
      signal: input.signal,
      inspectPrimary: (result) => {
        if (result.ok) completed = result.value;
      },
      close: async () => {
        const [first, ...remaining] = [
          ...input.siblingCleanup,
          ...(await releaseContainers(containers, input.resources)),
          ...(input.inventoryMembers === undefined
            ? []
            : await input.inventoryMembers.releaseResources()),
        ];
        if (first !== undefined)
          throw input.resources.cleanupFailure({ kind: "completed" }, [
            first,
            ...remaining,
          ]);
      },
      diagnostics: (scan) => ({ scan: jsonValueSchema.parse(scan) }),
    },
  );
  if (finalized.kind === "completed") return finalized.value;
  const cleanupIncomplete = finalized.error.cleanupIncomplete;
  if (cleanupIncomplete || finalized.kind === "cancelled") {
    const observed = completed ?? progress.assemble?.();
    if (observed !== undefined)
      input.visitInterruptedScan?.({
        ...prependLimitations(observed, [
          cleanupIncomplete ? SCAN_INTERRUPTED : SCAN_CANCELLED,
        ]),
        coverage:
          completed !== undefined && !cleanupIncomplete
            ? observed.coverage
            : "unknown",
      });
  }
  if (finalized.kind === "completed-cleanup-retained")
    throw analysisErrorWithCleanupDependencies(
      new ProviderAdapterError(RELEASE_EXPOSURE_PROVIDER.id, OPERATION, {
        cause: finalized.error.cause,
        diagnostics: finalized.error.diagnostics,
      }),
      finalized.error,
      OPERATION,
    );
  throw finalized.error;
};

interface ScanProgress {
  assemble?: () => ReleaseExposureScan;
}

const releaseContainers = async (
  containers: Map<string, OpenContainer>,
  resources: ArtifactResourceScope,
): Promise<Extract<ArtifactCleanupAttempt, { kind: "failed" }>[]> => {
  const owned = [...containers.values()].reverse();
  containers.clear();
  const failures: Extract<ArtifactCleanupAttempt, { kind: "failed" }>[] = [];
  for (const container of owned) {
    const outcome = await resources.release({
      kind: "reader",
      resource: container.path,
      reader: container.reader,
    });
    if (outcome.kind === "failed") failures.push(outcome);
  }
  return failures;
};

const scanOccurrences = async (
  input: ConsumeInput,
  containers: Map<string, OpenContainer>,
  progress: ScanProgress,
): Promise<ReleaseExposureScan> => {
  const occurrences = input.inventory?.occurrences ?? [];
  const byId = new Map(
    occurrences.map((occurrence) => [occurrence.occurrence_id, occurrence]),
  );
  const ordinals = new Map<string, number>();
  const seenPaths = new Map<string, number>();
  for (const occurrence of occurrences) {
    const ordinal = seenPaths.get(occurrence.logical_path) ?? 0;
    seenPaths.set(occurrence.logical_path, ordinal + 1);
    ordinals.set(occurrence.occurrence_id, ordinal);
  }
  const nodeFormat = new Map(
    (input.inventory?.nodes ?? []).map((node) => [
      node.artifact_id,
      node.format,
    ]),
  );
  const nodeSha = new Map(
    (input.inventory?.nodes ?? []).map((node) => [
      node.artifact_id,
      node.sha256,
    ]),
  );
  const parentsWithChildren = new Set(
    occurrences.flatMap((occurrence) =>
      occurrence.parent_occurrence_id === null
        ? []
        : [occurrence.parent_occurrence_id],
    ),
  );
  const formatOf = (occurrence: InventoryOccurrence): string => {
    const fromNode =
      occurrence.artifact_id === null
        ? undefined
        : nodeFormat.get(occurrence.artifact_id);
    if (fromNode !== undefined && EXTRACTABLE.has(fromNode)) return fromNode;
    return occurrence.artifact_format;
  };
  const rootFormat =
    input.inventory?.manifest.root_format ??
    (input.snapshot === null
      ? "directory"
      : sniffNativeFormat(input.snapshot)) ??
    "file";
  const state = createState(
    input.visitText,
    input.asarHeaderAdmission,
    input.path,
  );
  progress.assemble = () => assembleScan(input, state, rootFormat);
  if (EXTRACTABLE.has(rootFormat)) state.formats.add(rootFormat);
  if (!input.directory) await examineSelectedFile(state, input, rootFormat);
  for (const occurrence of occurrences) {
    if (isAborted(input.signal)) throw cancelledBy(OPERATION, input.signal);
    if (!input.directory && occurrence.parent_occurrence_id === null) continue;
    const packaged = packageAncestor(occurrence, byId, formatOf);
    const format = formatOf(occurrence);
    const logical = occurrence.logical_path;
    const hostPath = diskPath(input, occurrence, byId, formatOf);
    const location = hostPath ?? logical;
    if (hasCompanionName(logical)) state.companionPaths.add(location);
    noteUnfollowedMapLink(state, occurrence.entry_kind, logical, location);
    if (occurrence.entry_kind !== "file") continue;
    const nativeFormat = nativeFormatOf(occurrence, nodeFormat);
    const onDisk =
      nativeFormat !== null && hostPath !== null && isAbsolute(hostPath);
    if (onDisk && nativeFormat !== null) {
      if (!state.native.has(location)) {
        state.native.set(location, nativeFormat);
        const sha256 = shaOf(occurrence, nodeSha);
        if (sha256 !== undefined) state.nativeDigests.set(location, sha256);
        if (nativeFormat === "pe")
          await examinePdb(location, sha256, state, input);
        await scanEmbeddedPackage(
          input,
          occurrence,
          location,
          nativeFormat,
          containers,
          state,
        );
      }
      continue;
    }
    const packageKind = asPackageFormat(format);
    if (packageKind !== null && hostPath !== null) {
      state.formats.add(packageKind);
      if (
        !parentsWithChildren.has(occurrence.occurrence_id) &&
        isAbsolute(hostPath)
      )
        await scanUnexpandedContainer(
          input,
          occurrence,
          hostPath,
          packageKind,
          containers,
          state,
          shaOf(occurrence, nodeSha),
        );
      continue;
    }
    if (
      packageKind !== null &&
      !parentsWithChildren.has(occurrence.occurrence_id)
    ) {
      noteNestedPackage(state, packageKind, location);
      if (packaged !== undefined && !occurrence.encrypted) {
        state.readable += 1;
        pushSample(state.memberSamples, location);
      }
      continue;
    }
    await examineMember(state, input, {
      logical,
      format: nativeFormat ?? format,
      kind:
        ownerStatedKind(occurrence.format_metadata) ?? occurrence.artifact_kind,
      kindStated: ownerStatedKind(occurrence.format_metadata) !== null,
      encrypted: occurrence.encrypted,
      declaredSize: occurrence.declared_size,
      location,
      packageFormat:
        packaged === undefined ? null : asPackageFormat(formatOf(packaged)),
      insideSquashfs: isInsideSquashfs(occurrence, byId, formatOf),
      read: (budget) =>
        readOccurrence(
          input,
          occurrence,
          ordinals,
          containers,
          byId,
          formatOf,
          nodeSha,
          state,
          budget,
        ),
    });
  }
  if (!input.directory) await scanSiblings(input, state);
  noteUnreachedTargets(state);
  return assembleScan(input, state, rootFormat);
};

const assembleScan = (
  input: ConsumeInput,
  state: ScanState,
  rootFormat: string,
): ReleaseExposureScan => {
  const kind = targetKind(input.path, rootFormat, input.directory);
  const nativeImages = [...state.native.entries()].map(([path, format]) => {
    const sha256 = state.nativeDigests.get(path);
    return { path, format, ...(sha256 === undefined ? {} : { sha256 }) };
  });
  let skippedCompanions = state.skippedCompanions;
  for (const [key, paths] of state.uncertainLinkerMaps) {
    for (const [spelling, occurrences] of paths) {
      const named =
        state.mapTargets.get(key)?.has(spelling) ||
        state.scriptTargets.get(key)?.has(spelling);
      const examined = state.examinedMembers.get(key)?.get(spelling)?.size;
      if (!state.mapTargetsDiscarded && named && examined === 1) continue;
      skippedCompanions += occurrences.size;
    }
  }
  const scan = {
    target: {
      selected_path: input.path,
      kind,
      format: rootFormat,
      sha256: input.sha256,
    },
    subject: {
      path: input.path,
      sha256: input.subjectSha256,
      format: evidenceSubjectFormatSchema.safeParse(rootFormat).success
        ? rootFormat
        : "file",
    },
    native_images: nativeImages,
    fuse_candidates: [
      ...(kind === "app"
        ? [{ path: input.path, role: "app-bundle" as const }]
        : []),
      ...nativeImages.map((image) => ({
        path: image.path,
        role: "native-image" as const,
      })),
    ],
    source_maps: {
      embedded: state.embedded,
      without_sources: state.withoutSources,
      unparsed: state.unparsedMaps,
      skipped: state.skippedMaps,
      samples: [...state.mapSamples],
      embedded_paths: [...state.embeddedPaths],
      plain_paths: [...state.plainPaths],
    },
    extractable: {
      formats: [...state.formats],
      readable_members: state.readable,
      unreadable_members: state.unreadable,
      samples: [...state.memberSamples],
    },
    debug_companions: {
      paths: [
        ...state.companionPaths,
        ...[...state.linkerMapGuesses.values()].flatMap((paths) => [...paths]),
      ],
      skipped: skippedCompanions,
    },
    pdb: {
      examined: state.pdbExamined,
      paths: [...state.pdbPaths],
      image_paths: [...state.pdbImagePaths],
      path_bytes: [...state.pdbPathBytes],
      failed: state.pdbFailed,
    },
    text_members: {
      scanned: state.scannedText,
      skipped: state.skippedText,
    },
    coverage:
      input.inventory === undefined || state.coverageUnknown
        ? "unknown"
        : input.inventory.coverage.status === "complete"
          ? "complete"
          : "unknown",
    omitted: [
      ...(state.skippedMaps > 0
        ? [
            {
              subject: "source maps",
              count: state.skippedMaps,
              reason:
                "A source map exceeded the map count or byte allowance, could not be read, was a link that is not followed, was past the package entry cap or the HTML inline script limit, was declared but not found, or sat in a script that could not be fully decoded or examined as one; inline CSS source-map directives are not inspected.",
            },
          ]
        : []),
      ...(state.skippedText > 0
        ? [
            {
              subject: "text members",
              count: state.skippedText,
              reason:
                "A text member exceeded the text byte allowance, could not be read or fully decoded, or was past the package entry cap.",
            },
          ]
        : []),
      ...(skippedCompanions > 0
        ? [
            {
              subject: "debug companions",
              count: skippedCompanions,
              reason:
                "A .map file without a JavaScript name could not be classified, or the listing beside the selected file was incomplete.",
            },
          ]
        : []),
      ...(state.packagedNative > 0
        ? [
            {
              subject: PACKAGED_NATIVE_IMAGES,
              count: state.packagedNative,
              reason:
                "Go, Rust, and Electron fuse readers run on files on disk, not on images stored inside a package.",
            },
          ]
        : []),
      ...(state.unprobedImages > 0
        ? [
            {
              subject: "embedded package probes",
              count: state.unprobedImages,
              reason: `Only ${String(EMBEDDED_PROBE_LIMIT)} native images on disk, and packaged images up to the file byte allowance in total, are probed for an embedded package.`,
            },
          ]
        : []),
    ],
  } satisfies Omit<ReleaseExposureScan, "limitations">;
  const collected = state.limitations.toList();
  return {
    ...scan,
    ...boundedLimitations(
      scan,
      boundedList(
        [...(input.inventory?.limitations ?? []), ...collected.items],
        LIMITATION_CAP,
        collected.omitted,
      ),
    ),
  };
};

interface ScanState {
  embedded: number;
  withoutSources: number;
  unparsedMaps: number;
  skippedMaps: number;
  mapSamples: string[];
  embeddedPaths: string[];
  plainPaths: string[];
  formats: Set<string>;
  readable: number;
  unreadable: number;
  memberSamples: string[];
  companionPaths: Set<string>;
  linkerMapGuesses: Map<string, Set<string>>;
  uncertainLinkerMaps: Map<string, Map<string, Set<object>>>;
  skippedCompanions: number;
  pdbExamined: number;
  pdbPaths: string[];
  pdbImagePaths: string[];
  pdbPathBytes: ReleaseExposurePdbPathBytes[];
  pdbFailed: number;
  coverageUnknown: boolean;
  pdbAttempts: number;
  packagedPeReads: number;
  packagedNative: number;
  scannedText: number;
  skippedText: number;
  textBytes: number;
  memberBytesRead: number;
  embeddedProbes: number;
  packagedProbeBytes: number;
  unprobedImages: number;
  native: Map<string, NativeFormat>;
  nativeDigests: Map<string, string>;
  limitations: BoundedListCollector<string>;
  mapsRead: number;
  mapTargets: Map<string, Set<string>>;
  claimedMapTargets: Set<string>;
  examinedMembers: Map<string, Map<string, Set<MemberCompletion>>>;
  scriptTargets: Map<string, Set<string>>;
  scriptTargetBytes: number;
  mapTargetBytes: number;
  mapTargetsDiscarded: boolean;
  visitText: ReleaseExposureTextVisitor;
  readonly asarHeaderAdmission: AsarHeaderAdmission;
  readonly anchor: string;
}

const createState = (
  visitText: ReleaseExposureTextVisitor,
  asarHeaderAdmission: AsarHeaderAdmission,
  anchor: string,
): ScanState => ({
  asarHeaderAdmission,
  anchor,
  embedded: 0,
  withoutSources: 0,
  unparsedMaps: 0,
  skippedMaps: 0,
  mapSamples: [],
  embeddedPaths: [],
  plainPaths: [],
  formats: new Set(),
  readable: 0,
  unreadable: 0,
  memberSamples: [],
  companionPaths: new Set(),
  linkerMapGuesses: new Map(),
  uncertainLinkerMaps: new Map(),
  skippedCompanions: 0,
  pdbExamined: 0,
  pdbPaths: [],
  pdbImagePaths: [],
  pdbPathBytes: [],
  pdbFailed: 0,
  coverageUnknown: false,
  pdbAttempts: 0,
  packagedPeReads: 0,
  packagedNative: 0,
  scannedText: 0,
  skippedText: 0,
  textBytes: 0,
  memberBytesRead: 0,
  embeddedProbes: 0,
  packagedProbeBytes: 0,
  unprobedImages: 0,
  native: new Map(),
  nativeDigests: new Map(),
  limitations: new BoundedListCollector(LIMITATION_CAP),
  mapsRead: 0,
  mapTargets: new Map(),
  claimedMapTargets: new Set(),
  examinedMembers: new Map(),
  scriptTargets: new Map(),
  scriptTargetBytes: 0,
  mapTargetBytes: 0,
  mapTargetsDiscarded: false,
  visitText,
});

interface MemberCompletion {
  map: boolean;
  script: boolean;
}

interface MemberView {
  readonly completion: MemberCompletion;
  readonly logical: string;
  readonly format: string;
  readonly kind: string;
  readonly kindStated: boolean;
  readonly encrypted: boolean;
  readonly declaredSize: number | null;
  readonly location: string;
  readonly packageFormat: PackageFormat | null;
  /** Set for a file in a SquashFS image, which is no package but has only its bound reader. */
  readonly insideSquashfs?: boolean;
  readonly read: ReadMember;
}

type MemberRole = Pick<MemberView, "kind" | "logical">;

const isJavaScriptMember = (member: MemberRole): boolean =>
  member.kind === "javascript" || JAVASCRIPT_MEMBER_NAME.test(member.logical);

const isCssMember = (member: MemberRole): boolean =>
  member.logical.toLowerCase().endsWith(".css");

const isScriptPageMember = (member: MemberRole): boolean =>
  SCRIPT_PAGE_NAME.test(member.logical);

const holdsScripts = (member: MemberRole): boolean =>
  isJavaScriptMember(member) || isScriptPageMember(member);

const canDeclareMap = (member: MemberRole): boolean =>
  holdsScripts(member) || isCssMember(member);

const BUN_SCRIPT_LOADERS = new Set(["js", "jsx", "ts", "tsx"]);
const DENO_SCRIPT_MEDIA_TYPES = new Set([
  "JavaScript",
  "Jsx",
  "Mjs",
  "Cjs",
  "TypeScript",
  "Mts",
  "Cts",
  "Tsx",
]);

const ownerStatedKind = (
  metadata: ArtifactOccurrence["format_metadata"],
): string | null => {
  if (metadata?.kind === "bun-standalone-entry") {
    if (metadata.region === "sourcemap") return "source-map";
    if (
      metadata.region === "contents" &&
      BUN_SCRIPT_LOADERS.has(metadata.loader_name ?? "")
    )
      return "javascript";
    return null;
  }
  if (metadata?.kind === "deno-standalone-entry") {
    if (metadata.role === "remote-module") {
      if (metadata.media_type_name === "SourceMap") return "source-map";
      if (DENO_SCRIPT_MEDIA_TYPES.has(metadata.media_type_name ?? ""))
        return "javascript";
    }
    if (
      metadata.role === "vfs-source-map" ||
      metadata.role === "remote-source-map"
    )
      return "source-map";
    if (
      metadata.role === "vfs-transpiled" ||
      metadata.role === "remote-transpiled"
    )
      return "javascript";
  }
  if (metadata?.kind === "node-sea-entry" && metadata.role === "main-script")
    return "javascript";
  return null;
};

const asNativeFormat = (
  format: string | null | undefined,
): NativeFormat | null =>
  format !== undefined && format !== null && NATIVE.has(format)
    ? (format as NativeFormat)
    : null;

const nativeFormatOf = (
  occurrence: InventoryOccurrence,
  nodeFormat: Map<string, string>,
): NativeFormat | null => {
  // An embedded package keeps its container format. The host node may still
  // be pe or elf, and that native label must not hide the package.
  if (EXTRACTABLE.has(occurrence.artifact_format)) return null;
  const fromNode =
    occurrence.artifact_id === null
      ? undefined
      : nodeFormat.get(occurrence.artifact_id);
  if (fromNode !== undefined && EXTRACTABLE.has(fromNode)) return null;
  return asNativeFormat(occurrence.artifact_format) ?? asNativeFormat(fromNode);
};

const shaOf = (
  occurrence: InventoryOccurrence,
  nodeSha: Map<string, string>,
): string | undefined =>
  occurrence.artifact_id === null
    ? undefined
    : nodeSha.get(occurrence.artifact_id);

const examineSelectedFile = async (
  state: ScanState,
  input: ConsumeInput,
  rootFormat: string,
): Promise<void> => {
  const members = input.inventoryMembers;
  const rootSize = input.snapshot?.length ?? members?.rootSize ?? 0;
  const fullBytes =
    input.snapshot !== null
      ? input.snapshot
      : members?.readRootBytes !== undefined &&
          rootSize <= MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES
        ? await members.readRootBytes(input.maxFileBytes, input.signal)
        : null;
  let nativeFormat = asNativeFormat(rootFormat);
  if (members?.rootNativeFacts !== undefined) {
    nativeFormat ??= members.rootNativeFacts.nativeFormat;
    if (nativeFormat === null && members.rootNativeFacts.malformedPe) {
      noteUnresolvedPe(state, input.path, "malformed");
      return;
    }
  } else {
    const fallbackBytes = fullBytes ?? Buffer.alloc(0);
    nativeFormat ??= sniffNativeFormat(fallbackBytes, fallbackBytes.length);
    if (
      nativeFormat === null &&
      peHeaderState(fallbackBytes, fallbackBytes.length) === "malformed"
    ) {
      noteUnresolvedPe(state, input.path, "malformed");
      return;
    }
  }
  if (nativeFormat !== null) {
    state.native.set(input.path, nativeFormat);
    if (input.sha256 !== null)
      state.nativeDigests.set(input.path, input.sha256);
  }
  if (nativeFormat === "pe") {
    const peBytes =
      fullBytes ??
      (await members?.readRootBytes?.(input.maxFileBytes, input.signal)) ??
      Buffer.alloc(0);
    readPdb(state, peBytes, input.path);
  }
  await examineMember(state, input, {
    logical: basename(input.path),
    format: nativeFormat ?? rootFormat,
    kind: "file",
    kindStated: false,
    encrypted: false,
    declaredSize: rootSize,
    location: input.path,
    packageFormat: null,
    read: async (budget) => {
      if (fullBytes !== null) return fitAllowance(fullBytes, budget);
      if (budget < rootSize) {
        const prefix =
          members?.readRootRange !== undefined
            ? await members.readRootRange(
                0,
                Math.min(rootSize, MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES),
                input.signal,
              )
            : Buffer.alloc(0);
        return overAllowance(prefix);
      }
      if (members?.readRootBytes === undefined) return { kind: "unread" };
      return fitAllowance(
        await members.readRootBytes(input.maxFileBytes, input.signal),
        budget,
      );
    },
  });
};

const examineMember = async (
  state: ScanState,
  context: ScanContext,
  listed: Omit<MemberView, "completion">,
): Promise<void> => {
  const completion: MemberCompletion = { map: false, script: false };
  const source = { ...listed, completion };
  recordMemberCompletion(state, listed.location, completion);
  const { packageFormat } = listed;
  if (packageFormat !== null) state.formats.add(packageFormat);
  let readable = false;
  const map = isDeclaredMap(state, source);
  const member =
    !map &&
    asNativeFormat(listed.format) === null &&
    isScriptTarget(state, listed.location)
      ? { ...source, kind: "javascript" }
      : source;
  completion.map = map;
  completion.script = !map && isJavaScriptMember(member);
  const native = asNativeFormat(member.format) !== null;
  if (member.encrypted) noteUnreadMember(state, member);
  else if (native) {
    if (packageFormat !== null || listed.insideSquashfs)
      readable = await examinePackagedBinary(state, member, context);
  } else if (map) readable = await examineMapMember(state, member, context);
  else if (isText(member.logical, member.kind))
    readable = await examineTextMember(state, member, context);
  else if (packageFormat !== null)
    readable = await examinePackagedBinary(state, member, context);
  else {
    const probe = await member.read(MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES);
    noteUnresolvedPeRead(state, member, probe);
    await examineProbedText(state, member, probe, context);
  }
  if (packageFormat === null) return;
  if (!readable) {
    state.unreadable += 1;
    return;
  }
  state.readable += 1;
  pushSample(state.memberSamples, member.location);
};

const noteUnreadMember = (state: ScanState, member: MemberView): void => {
  if (canDeclareMap(member)) state.skippedMaps += 1;
  if (
    member.packageFormat !== null &&
    !member.kindStated &&
    asNativeFormat(member.format) === null
  ) {
    if (isDeclaredMap(state, member))
      noteUnreadMap(state, memberMapReference(member), null);
    noteUnreadBinary(state, member);
    return;
  }
  if (asNativeFormat(member.format) !== null) noteUnreadBinary(state, member);
  else if (isDeclaredMap(state, member)) {
    noteUnreadMap(state, memberMapReference(member), null);
    state.skippedText += 1;
  } else if (isText(member.logical, member.kind)) state.skippedText += 1;
  else noteUnreadBinary(state, member);
};

const memberMapReference = (member: MemberView): SourceMapReference =>
  member.kindStated && member.kind === "source-map"
    ? {
        location: member.location,
        kind: "javascript-source-map",
        occurrence: member.completion,
      }
    : namedMapReference(member.logical, member.location, member.completion);

/**
 * A member whose bytes were not read. A native one may carry a package that
 * nothing here can clear, so member coverage stays unknown, as it does for a
 * packaged image the embedded-package probe could not read. An unclassified
 * one whose header was never read may be such an image too, so it leaves
 * coverage unknown as well. A caller that counts the failed read itself passes
 * `countUnreadable: false`, so the member is counted once.
 */
const noteUnreadBinary = (
  state: ScanState,
  member: MemberView,
  countUnreadable = true,
): void => {
  const native = asNativeFormat(member.format);
  if (native !== null) {
    state.packagedNative += 1;
    if (countUnreadable) noteUnexaminedPackage(state);
    else state.coverageUnknown = true;
    pushLimitation(
      state,
      `Did not probe ${member.location} for an embedded package.`,
    );
  } else {
    state.skippedText += 1;
    state.coverageUnknown = true;
    pushLimitation(
      state,
      `Could not read ${member.location} to rule out a native image or package.`,
    );
  }
  if (native === "pe" || PE_MEMBER_NAME.test(member.logical))
    notePeNotExamined(state, member.location);
};

const notePeNotExamined = (state: ScanState, location: string): void => {
  state.pdbFailed += 1;
  pushLimitation(state, `Did not examine PE debug records in ${location}.`);
};

const examineMapMember = async (
  state: ScanState,
  member: MemberView,
  context: ScanContext,
): Promise<boolean> => {
  const undeclared =
    !(member.kindStated && member.kind === "source-map") &&
    member.logical.toLowerCase().endsWith(".map") &&
    !claimMapTarget(state, member.location);
  const declared: SourceMapReference & Pick<MemberView, "read"> = {
    ...(undeclared
      ? memberMapReference(member)
      : {
          location: member.location,
          kind: "javascript-source-map" as const,
          genericName:
            !(member.kindStated && member.kind === "source-map") &&
            member.logical.toLowerCase().endsWith(".map") &&
            !isJavaScriptSourceMapName(member.logical),
          occurrence: member.completion,
        }),
    read: member.read,
  };
  const bytesReadBefore = state.memberBytesRead;
  const read = await readMap(state, declared);
  const header = read === null ? null : headerOfRead(read.loaded);
  if (undeclared && read !== null && header !== null && hasNodeShebang(header))
    return examineShebangMap(state, member, read.loaded, bytesReadBefore);
  if (
    undeclared &&
    read !== null &&
    header !== null &&
    nodeShebang(header) === undefined
  ) {
    state.skippedMaps += 1;
    state.skippedCompanions += 1;
    if (read.loaded.kind === "bytes")
      scanText(
        state,
        member,
        read.loaded.bytes.length,
        decodeMemberText(read.loaded.bytes),
      );
    else state.skippedText += 1;
    return true;
  }
  const packaged =
    read === null ? null : packagedFormatOfRead(state, member, read.loaded);
  if (packaged === "asar") {
    noteNestedPackage(state, "asar", member.location);
    return true;
  }
  if (packaged !== null)
    return examinePackagedBinary(
      state,
      { ...member, format: packaged },
      context,
    );
  if (
    read !== null &&
    member.packageFormat !== null &&
    !member.kindStated &&
    noteUnresolvedPeRead(state, member, read.loaded)
  ) {
    if (read.loaded.kind === "bytes")
      scanText(
        state,
        member,
        read.loaded.bytes.length,
        decodeMemberText(read.loaded.bytes),
      );
    else state.skippedText += 1;
    return true;
  }
  if (read !== null) settleMapRead(state, declared, read);
  const loaded = read?.loaded ?? null;
  if (loaded?.kind === "bytes")
    scanText(
      state,
      member,
      loaded.bytes.length,
      decodeMemberText(loaded.bytes),
    );
  else if (
    header === null &&
    member.packageFormat !== null &&
    !member.kindStated
  )
    noteUnreadBinary(state, member);
  else state.skippedText += 1;
  return loaded?.kind !== "unread";
};

const examineShebangMap = (
  state: ScanState,
  member: MemberView,
  loaded: MemberRead,
  bytesReadBefore: number,
): boolean => {
  member.completion.map = false;
  member.completion.script = true;
  const remaining = MAX_RELEASE_EXPOSURE_TEXT_BYTES - state.textBytes;
  if (
    loaded.kind === "bytes" &&
    loaded.bytes.length <=
      Math.min(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES, remaining)
  )
    return examineLoadedText(
      state,
      { ...member, kind: "javascript" },
      loaded,
      bytesReadBefore,
    );
  state.textBytes += Math.min(
    Math.max(remaining, 0),
    state.memberBytesRead - bytesReadBefore,
  );
  state.skippedText += 1;
  state.skippedMaps += 1;
  return loaded.kind !== "unread";
};

const headerOfRead = (loaded: MemberRead): Buffer | null =>
  loaded.kind === "bytes"
    ? loaded.bytes
    : loaded.kind === "over_allowance"
      ? loaded.prefix
      : null;

const chargeMapRead = (
  state: ScanState,
): { hasSlot: boolean; bytes: number } => {
  if (state.mapsRead >= MAX_RELEASE_EXPOSURE_SOURCE_MAPS)
    return { hasSlot: false, bytes: MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES };
  state.mapsRead += 1;
  return { hasSlot: true, bytes: MAX_RELEASE_EXPOSURE_SOURCE_MAP_BYTES };
};

interface MapRead {
  readonly hasSlot: boolean;
  readonly loaded: MemberRead;
}

const readMap = async (
  state: ScanState,
  map: SourceMapReference & Pick<MemberView, "read">,
): Promise<MapRead | null> => {
  const { hasSlot, bytes } = chargeMapRead(state);
  if (!hasSlot && map.kind === "javascript-source-map") {
    state.skippedMaps += 1;
    return null;
  }
  return { hasSlot, loaded: await map.read(bytes) };
};

const settleMapRead = (
  state: ScanState,
  map: SourceMapReference,
  { hasSlot, loaded }: MapRead,
): void => {
  if (loaded.kind === "unread") noteUnreadMap(state, map, null);
  else if (loaded.kind === "over_allowance")
    noteUnreadMap(state, map, loaded.prefix);
  else if (hasSlot) readSourceMap(state, map, loaded.bytes);
  else noteUnreadMap(state, map, loaded.bytes);
};

const noteUnreadMap = (
  state: ScanState,
  map: SourceMapReference,
  prefix: Buffer | null,
): void => {
  if (map.kind === "javascript-source-map") {
    state.skippedMaps += 1;
    if (map.genericName === true) noteUncertainLinkerMap(state, map);
    return;
  }
  if (prefix !== null && !mayHaveSourceMapPrefix(prefix)) {
    noteLinkerMapGuess(state, map.location);
    return;
  }
  state.skippedMaps += 1;
  noteUncertainLinkerMap(state, map);
};

const readSourceMap = (
  state: ScanState,
  map: SourceMapReference,
  bytes: Buffer,
): void => {
  const text = mapText(bytes);
  if (text !== null) {
    readSourceMapText(state, map, text.text, text.complete);
    return;
  }
  pushSample(state.mapSamples, map.location);
  state.unparsedMaps += 1;
  if (map.kind === "possible-linker-map" || map.genericName === true)
    noteUncertainLinkerMap(state, map);
};

const readSourceMapText = (
  state: ScanState,
  map: SourceMapReference,
  text: string,
  complete: boolean,
): void => {
  const inspected = inspectSourceMapSourceContent(
    text,
    complete
      ? {}
      : { hasObservedContent: (content) => /[^\ufffd]/u.test(content) },
  );
  if (inspected.embedded) {
    state.embedded += 1;
    pushSample(state.embeddedPaths, map.location);
  }
  if (complete && inspected.complete) {
    pushSample(state.mapSamples, map.location);
    if (!inspected.embedded) {
      state.withoutSources += 1;
      pushSample(state.plainPaths, map.location);
    }
    return;
  }
  if (
    map.kind === "possible-linker-map" &&
    !mayHaveSourceMapText(text) &&
    (complete || hasVisibleNonMapPrefix(text))
  ) {
    noteLinkerMapGuess(state, map.location);
    return;
  }
  if (
    !complete &&
    (map.kind === "possible-linker-map" || map.genericName === true)
  )
    noteUncertainLinkerMap(state, map);
  pushSample(state.mapSamples, map.location);
  state.unparsedMaps += 1;
};

const scriptHoldsMap = (
  state: ScanState,
  member: MemberView,
  text: string,
): boolean => {
  if (!isJavaScriptMember(member)) return false;
  if (
    !member.logical.toLowerCase().endsWith(".map") &&
    !isScriptTarget(state, member.location)
  )
    return false;
  return isSourceMapJsonObject(text);
};

const readScriptAsMap = (
  state: ScanState,
  member: MemberView,
  bytes: Buffer,
  text: MemberText,
): void => {
  const { hasSlot } = chargeMapRead(state);
  if (hasSlot && bytes.length <= MAX_RELEASE_EXPOSURE_SOURCE_MAP_BYTES)
    readSourceMapText(
      state,
      {
        location: member.location,
        kind: "javascript-source-map",
        occurrence: member.completion,
      },
      text.text,
      text.complete,
    );
  else state.skippedMaps += 1;
};

const examineTextMember = async (
  state: ScanState,
  member: MemberView,
  context: ScanContext,
): Promise<boolean> => {
  if (isCssMember(member)) state.skippedMaps += 1;
  const remaining = MAX_RELEASE_EXPOSURE_TEXT_BYTES - state.textBytes;
  if (remaining <= 0) {
    // A packaged member's name is not its format, so one whose header was
    // never read may be a native image or package, as an unread `.bin` may.
    if (member.packageFormat !== null && !member.kindStated) {
      state.coverageUnknown = true;
      pushLimitation(
        state,
        `Did not read ${member.location} past the text allowance to rule out a native image or package.`,
      );
    }
    state.skippedText += 1;
    if (!isCssMember(member)) state.skippedMaps += 1;
    return true;
  }
  const bytesReadBefore = state.memberBytesRead;
  const loaded = await member.read(
    Math.min(MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES, remaining),
  );
  const packaged = packagedFormatOfRead(state, member, loaded);
  if (packaged !== null) {
    state.textBytes += state.memberBytesRead - bytesReadBefore;
    if (packaged !== "asar")
      return examinePackagedBinary(
        state,
        { ...member, format: packaged },
        context,
      );
    noteNestedPackage(state, "asar", member.location);
    return true;
  }
  if (member.packageFormat !== null && !member.kindStated) {
    const pe = peHeaderOfRead(member, loaded);
    if (loaded.kind === "over_allowance" || pe === "malformed")
      noteUnresolvedPe(state, member.location, pe, true);
  }
  return examineLoadedText(
    state,
    scriptRoleOfRead(member, loaded),
    loaded,
    bytesReadBefore,
  );
};

const scriptRoleOfRead = (
  member: MemberView,
  loaded: MemberRead,
): MemberView => {
  if (holdsScripts(member)) return member;
  const header = headerOfRead(loaded);
  if (header === null || !hasNodeShebang(header)) return member;
  member.completion.script = true;
  return { ...member, kind: "javascript" };
};

const examineLoadedText = (
  state: ScanState,
  member: MemberView,
  loaded: MemberRead,
  bytesReadBefore: number,
): boolean => {
  if (loaded.kind === "bytes") {
    const text = decodeMemberText(loaded.bytes);
    scanText(state, member, loaded.bytes.length, text);
    if (holdsScripts(member)) {
      if (text === null) state.skippedMaps += 1;
      else if (scriptHoldsMap(state, member, text.text))
        readScriptAsMap(state, member, loaded.bytes, text);
      else {
        const skippedBefore = state.skippedMaps;
        if (isJavaScriptMember(member))
          examineInlineMaps(
            state,
            member,
            text.text,
            member.logical,
            text.complete,
          );
        if (isScriptPageMember(member))
          examineHtmlScripts(state, member, text.text, text.complete);
        if (!text.complete && state.skippedMaps === skippedBefore)
          state.skippedMaps += 1;
      }
    } else if (!isCssMember(member) && nodeShebang(loaded.bytes) === undefined)
      state.skippedMaps += 1;
  } else {
    state.textBytes += state.memberBytesRead - bytesReadBefore;
    // A packaged member's name is not its format, so one whose header was
    // never read may be a native image or package, as an unread `.bin` may.
    if (
      loaded.kind === "unread" &&
      member.packageFormat !== null &&
      !member.kindStated
    )
      noteUnreadBinary(state, member);
    else state.skippedText += 1;
    // A header cut short of its first line, or never read, cannot rule out a
    // Node shebang, so a text-named member's maps stay unassessed as well.
    if (
      holdsScripts(member) ||
      (!isCssMember(member) && shebangUndecided(headerOfRead(loaded)))
    )
      state.skippedMaps += 1;
  }
  return loaded.kind !== "unread";
};

const shebangUndecided = (header: Buffer | null): boolean =>
  header === null ||
  ("#!".startsWith(header.toString("latin1", 0, 2)) &&
    !header.includes(0x0a)) ||
  nodeShebang(header) === undefined;

const hasNodeShebang = (prefix: Buffer): boolean =>
  nodeShebang(prefix) === true;

const packagedFormatOfRead = (
  state: ScanState,
  member: MemberView,
  loaded: MemberRead,
): NativeFormat | "asar" | null => {
  if (member.packageFormat === null || member.kindStated) return null;
  if (loaded.kind === "unread") return null;
  const header = loaded.kind === "bytes" ? loaded.bytes : loaded.prefix;
  if (header === null) return null;
  const native = sniffNativeFormat(
    header,
    loaded.kind === "bytes" ? header.length : member.declaredSize,
  );
  if (native !== null) return native;
  return probeNestedAsar(
    state,
    member.location,
    header,
    loaded.kind === "bytes",
  )
    ? "asar"
    : null;
};

const examineProbedText = async (
  state: ScanState,
  member: MemberView,
  probe: MemberRead,
  context: ScanContext,
): Promise<void> => {
  const prefix =
    probe.kind === "bytes"
      ? probe.bytes
      : probe.kind === "over_allowance"
        ? probe.prefix
        : null;
  if (prefix === null) {
    state.skippedText += 1;
    state.skippedMaps += 1;
  } else if (hasNodeShebang(prefix)) {
    member.completion.script = true;
    await examineTextMember(state, { ...member, kind: "javascript" }, context);
  } else if (
    prefix.length > 0 &&
    (!prefix.includes(0) || declaresTextEncoding(prefix))
  )
    await examineTextMember(state, member, context);
};

const examineHtmlScripts = (
  state: ScanState,
  member: MemberView,
  source: string,
  complete: boolean,
): void => {
  const { scripts, inlineScripts, inlineScriptCount } =
    htmlArtifactReferences(source);
  for (const { scriptPath, scriptType, baseHref } of scripts)
    if (scriptType !== null)
      noteScriptReference(state, member, scriptPath, baseHref, complete);
  for (const script of inlineScripts)
    examineInlineMaps(
      state,
      member,
      script.text,
      script.scriptType === "module" ? "inline.mjs" : "inline.js",
      complete,
    );
  state.skippedMaps += inlineScriptCount - inlineScripts.length;
};

const noteScriptReference = (
  state: ScanState,
  member: MemberView,
  scriptPath: string,
  baseHref: string | null,
  complete: boolean,
): void => {
  const reference = htmlUrlText(scriptPath);
  const hasFileAuthority = /^file:[/\\]{2}/iu.test(reference);
  const applicableBase = hasFileAuthority ? null : baseHref;
  if (
    !complete &&
    (stripQueryAndFragment(reference).includes("\ufffd") ||
      (applicableBase !== null &&
        stripQueryAndFragment(applicableBase).includes("\ufffd")))
  ) {
    state.skippedMaps += 1;
    return;
  }
  try {
    const page = pathToFileURL(anchoredLocation(state, member.location));
    const url = new URL(
      reference,
      applicableBase === null ? page : new URL(applicableBase, page),
    );
    if (url.protocol === "http:" || url.protocol === "https:") return;
    noteScriptTarget(state, fileURLToPath(url));
  } catch {
    state.skippedMaps += 1;
  }
};

const noteScriptTarget = (state: ScanState, location: string): void => {
  const target = memberLocationKey(state, location);
  const spellings = state.scriptTargets.get(target);
  const spelling = anchoredLocation(state, location);
  retractLinkerMapGuesses(state, location);
  if (spellings?.has(spelling)) return;
  state.scriptTargetBytes += Buffer.byteLength(spelling);
  if (state.scriptTargetBytes > MAX_RELEASE_EXPOSURE_SCRIPT_TARGET_BYTES) {
    state.skippedMaps += 1;
    state.mapTargetsDiscarded = true;
  } else if (spellings === undefined)
    state.scriptTargets.set(target, new Set([spelling]));
  else spellings.add(spelling);
};

const isScriptTarget = (state: ScanState, location: string): boolean =>
  state.scriptTargets
    .get(memberLocationKey(state, location))
    ?.has(anchoredLocation(state, location)) === true;

const examineInlineMaps = (
  state: ScanState,
  member: MemberView,
  source: string,
  sourcePath: string,
  complete: boolean,
): void => {
  const parsed = parseJavaScriptSource(source, sourcePath);
  if (parsed === null) {
    state.skippedMaps += 1;
    return;
  }
  const directives = createJavaScriptAnalysisAccumulator(source.length);
  addSourceMapDirectives(source, parsed.comments ?? [], directives);
  for (const { declared_url: url } of directives.sourceMaps) {
    // URL schemes are case-insensitive (RFC 3986 section 3.1).
    if (!/^data:/iu.test(url)) {
      noteLocalMapReference(state, member, url, complete);
      continue;
    }
    if (state.mapsRead >= MAX_RELEASE_EXPOSURE_SOURCE_MAPS) {
      state.skippedMaps += 1;
      continue;
    }
    if (!complete) {
      const raw = url.split("#", 1)[0] ?? "";
      if (raw.slice(raw.indexOf(",") + 1).includes("\ufffd")) {
        state.skippedMaps += 1;
        continue;
      }
    }
    const inline = decodeInlineDataUrl(
      url,
      MAX_RELEASE_EXPOSURE_SOURCE_MAP_BYTES,
    );
    if (inline.kind === "invalid") {
      state.unparsedMaps += 1;
      continue;
    }
    if (inline.kind !== "decoded") {
      state.skippedMaps += 1;
      continue;
    }
    state.mapsRead += 1;
    readSourceMap(
      state,
      { kind: "javascript-source-map", location: member.location },
      inline.bytes,
    );
  }
};

const noteLocalMapReference = (
  state: ScanState,
  member: MemberView,
  url: string,
  complete: boolean,
): void => {
  const path = stripQueryAndFragment(url);
  if (!complete && path.includes("\ufffd")) {
    state.skippedMaps += 1;
    return;
  }
  if (/^file:/iu.test(url)) {
    try {
      noteMapTarget(state, fileURLToPath(url));
    } catch {
      state.skippedMaps += 1;
    }
    return;
  }
  if (!isAbsolute(path) && hasScheme(url)) return;
  if (path.length === 0) return;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    state.skippedMaps += 1;
    return;
  }
  noteMapTarget(
    state,
    resolve(dirname(anchoredLocation(state, member.location)), decoded),
  );
};

const noteMapTarget = (state: ScanState, location: string): void => {
  const target = memberLocationKey(state, location);
  const spellings = state.mapTargets.get(target);
  const spelling = anchoredLocation(state, location);
  if (state.examinedMembers.get(target)?.has(spelling) === true)
    state.claimedMapTargets.add(target);
  // Retract once per exact declaration; repeating it must not consume peers
  // that only share its normalized lookup key.
  state.skippedMaps += retractLinkerMapGuesses(state, location);
  if (spellings?.has(spelling)) return;
  state.mapTargetBytes += Buffer.byteLength(spelling);
  if (state.mapTargetBytes > MAX_RELEASE_EXPOSURE_MAP_TARGET_BYTES) {
    state.skippedMaps += 1;
    state.mapTargetsDiscarded = true;
  } else if (spellings === undefined)
    state.mapTargets.set(target, new Set([spelling]));
  else spellings.add(spelling);
};

const claimMapTarget = (state: ScanState, location: string): boolean => {
  const key = memberLocationKey(state, location);
  if (
    state.mapTargets.get(key)?.has(anchoredLocation(state, location)) !== true
  )
    return false;
  state.claimedMapTargets.add(key);
  return true;
};

const memberLocationKey = (state: ScanState, location: string): string =>
  logicalPathNfc(anchoredLocation(state, location));

const anchoredLocation = (state: ScanState, location: string): string =>
  resolve(state.anchor, location);

const retractLinkerMapGuesses = (
  state: ScanState,
  location: string,
): number => {
  const key = memberLocationKey(state, location);
  const paths = state.linkerMapGuesses.get(key);
  if (paths === undefined) return 0;
  const spelling = anchoredLocation(state, location);
  const guess = [...paths].find(
    (path) => anchoredLocation(state, path) === spelling,
  );
  if (guess !== undefined) {
    paths.delete(guess);
    if (paths.size === 0) state.linkerMapGuesses.delete(key);
    return 1;
  }
  if (
    state.examinedMembers.get(key)?.has(spelling) === true &&
    (state.mapTargets.get(key)?.has(spelling) === true ||
      state.scriptTargets.get(key)?.has(spelling) === true)
  )
    return 0;
  state.skippedCompanions += paths.size;
  state.linkerMapGuesses.delete(key);
  return paths.size;
};

const noteLinkerMapGuess = (state: ScanState, location: string): void => {
  if (state.mapTargetsDiscarded) {
    state.skippedMaps += 1;
    state.skippedCompanions += 1;
    return;
  }
  const key = memberLocationKey(state, location);
  const paths = state.linkerMapGuesses.get(key) ?? new Set();
  state.linkerMapGuesses.set(key, paths.add(location));
};

const noteUncertainLinkerMap = (
  state: ScanState,
  map: SourceMapReference,
): void => {
  const key = memberLocationKey(state, map.location);
  const spelling = anchoredLocation(state, map.location);
  const paths =
    state.uncertainLinkerMaps.get(key) ?? new Map<string, Set<object>>();
  const occurrences = paths.get(spelling) ?? new Set<object>();
  paths.set(spelling, occurrences.add(map.occurrence ?? map));
  state.uncertainLinkerMaps.set(key, paths);
};

const isDeclaredMap = (state: ScanState, member: MemberView): boolean => {
  if (member.kindStated && member.kind === "source-map") return true;
  const key = memberLocationKey(state, member.location);
  if (state.mapTargets.has(key)) return true;
  if (member.kind === "javascript" || isScriptTarget(state, member.location))
    return false;
  return isSourceMap(member.logical, member.kind);
};

const recordMemberCompletion = (
  state: ScanState,
  location: string,
  completion: MemberCompletion,
): void => {
  const key = memberLocationKey(state, location);
  const bucket =
    state.examinedMembers.get(key) ?? new Map<string, Set<MemberCompletion>>();
  const spelling = anchoredLocation(state, location);
  const members = bucket.get(spelling) ?? new Set<MemberCompletion>();
  members.add(completion);
  bucket.set(spelling, members);
  state.examinedMembers.set(key, bucket);
};

const completedTarget = (
  state: ScanState,
  location: string,
  role: keyof MemberCompletion,
): boolean => {
  const bucket = state.examinedMembers.get(memberLocationKey(state, location));
  const exact = bucket?.get(anchoredLocation(state, location));
  const candidates =
    exact === undefined
      ? [...(bucket?.values() ?? [])].flatMap((members) => [...members])
      : [...exact];
  return candidates.length > 0 && candidates.every((member) => member[role]);
};

const noteUnreachedTargets = (state: ScanState): void => {
  for (const [target, spellings] of state.mapTargets) {
    const examined = [...spellings].every((spelling) =>
      completedTarget(state, spelling, "map"),
    );
    if (!examined) state.skippedMaps += 1;
    if (state.claimedMapTargets.has(target)) continue;
    const guesses = state.linkerMapGuesses.get(target);
    if (guesses === undefined) continue;
    state.linkerMapGuesses.delete(target);
    state.skippedCompanions += guesses.size;
    if (examined) state.skippedMaps += guesses.size;
  }
  for (const spellings of state.scriptTargets.values())
    if (
      ![...spellings].every((spelling) =>
        completedTarget(state, spelling, "script"),
      )
    )
      state.skippedMaps += 1;
};

const scanText = (
  state: ScanState,
  member: MemberView,
  byteLength: number,
  text: MemberText | null,
): void => {
  if (
    byteLength > MAX_RELEASE_EXPOSURE_TEXT_MEMBER_BYTES ||
    state.textBytes + byteLength > MAX_RELEASE_EXPOSURE_TEXT_BYTES
  ) {
    state.skippedText += 1;
    return;
  }
  state.textBytes += byteLength;
  if (text === null) {
    state.skippedText += 1;
    return;
  }
  if (text.complete) state.scannedText += 1;
  else state.skippedText += 1;
  state.visitText(text.text, member.location);
};

const examinePackagedBinary = async (
  state: ScanState,
  member: MemberView,
  context: ScanContext,
): Promise<boolean> => {
  const probe = await member.read(MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES);
  if (probe.kind === "unread") {
    noteUnreadBinary(state, member, false);
    return false;
  }
  const header = probe.kind === "bytes" ? probe.bytes : probe.prefix;
  const native =
    asNativeFormat(member.format) ??
    (header === null
      ? null
      : sniffNativeFormat(
          header,
          probe.kind === "bytes" ? header.length : member.declaredSize,
        ));
  if (native === null) noteUnresolvedPeRead(state, member, probe);
  if (
    native === null &&
    header !== null &&
    probeNestedAsar(state, member.location, header, probe.kind === "bytes")
  ) {
    noteNestedPackage(state, "asar", member.location);
    return true;
  }
  let probedImage: Extract<MemberRead, { kind: "bytes" }> | null = null;
  if (native !== null) {
    state.packagedNative += 1;
    probedImage = await probePackagedImage(state, member, native, context);
  } else await examineProbedText(state, member, probe, context);
  if (native !== "pe") return true;
  if (isAborted(context.signal)) throw cancelledBy(OPERATION, context.signal);
  if (state.packagedPeReads >= MAX_RELEASE_EXPOSURE_PACKAGED_PE_READS) {
    notePeNotExamined(state, member.location);
    return true;
  }
  state.packagedPeReads += 1;
  const image =
    probe.kind === "bytes"
      ? probe
      : (probedImage ??
        (await member.read(MAX_RELEASE_EXPOSURE_PACKAGED_PE_BYTES)));
  if (image.kind === "bytes") readPdb(state, image.bytes, member.location);
  else notePeNotExamined(state, member.location);
  return image.kind !== "unread";
};

const peHeaderOfRead = (
  member: MemberView,
  loaded: MemberRead,
): PeHeaderState => {
  const header = headerOfRead(loaded);
  return header === null
    ? "other"
    : peHeaderState(
        header,
        loaded.kind === "bytes" ? header.length : member.declaredSize,
      );
};

const noteUnresolvedPeRead = (
  state: ScanState,
  member: MemberView,
  loaded: MemberRead,
): boolean =>
  noteUnresolvedPe(
    state,
    member.location,
    peHeaderOfRead(member, loaded),
    member.packageFormat !== null,
  );

const noteUnresolvedPe = (
  state: ScanState,
  location: string,
  header: PeHeaderState,
  packaged = false,
): boolean => {
  if (header === "malformed") {
    state.pdbFailed += 1;
    pushLimitation(
      state,
      `Could not decode the PE header in ${location} to inspect debug records.`,
    );
    return true;
  }
  if (header !== "unexamined") return false;
  notePeNotExamined(state, location);
  if (packaged) {
    state.packagedNative += 1;
    noteUnexaminedPackage(state);
  }
  return true;
};

const recordPdbResult = (
  state: ScanState,
  parsed: ReturnType<typeof inspectPeCodeViewFromBuffer>,
  imagePath: string,
): void => {
  if (!parsed.ok) {
    state.pdbFailed += 1;
    pushLimitation(state, `${imagePath}: ${parsed.error.message}`);
  } else if (parsed.value !== undefined) {
    const record = parsed.value;
    if (record.pdbPath !== null) pushSample(state.pdbPaths, record.pdbPath);
    else if (
      state.pdbPathBytes.length < MAX_RELEASE_EXPOSURE_SAMPLES &&
      !state.pdbPathBytes.some(
        ({ image_path, bytes_hex }) =>
          image_path === imagePath && bytes_hex === record.pdbPathBytesHex,
      )
    )
      state.pdbPathBytes.push({
        image_path: imagePath,
        bytes_hex: record.pdbPathBytesHex,
        encoding: "unknown",
      });
    pushSample(state.pdbImagePaths, imagePath);
  }
};

const readPdb = (state: ScanState, bytes: Buffer, imagePath: string): void => {
  const header = observeMzWindowsHeader(bytes);
  if (header.state !== "declared" || header.signature !== "PE") {
    state.pdbFailed += 1;
    return;
  }
  state.pdbExamined += 1;
  try {
    recordPdbResult(
      state,
      inspectPeCodeViewFromBuffer(bytes, header.offset),
      imagePath,
    );
  } catch {
    state.pdbFailed += 1;
  }
};

const readPdbFromHandle = async (
  state: ScanState,
  handle: StableArtifactHandle,
  imagePath: string,
): Promise<void> => {
  const readRange: StableArtifactHandle["readRange"] = (offset, length) =>
    offset >= 0 && length >= 0 && offset + length <= handle.prefix.length
      ? Promise.resolve(handle.prefix.subarray(offset, offset + length))
      : handle.readRange(offset, length);
  let header = observeMzWindowsHeader(handle.prefix, handle.size);
  if (header.state === "signature-needed") {
    const sigLength = Math.min(4, handle.size - header.offset);
    const sigBytes =
      sigLength > 0
        ? await readRange(header.offset, sigLength)
        : Buffer.alloc(0);
    header = observeMzWindowsHeader(handle.prefix, handle.size, {
      offset: header.offset,
      bytes: sigBytes,
    });
  }
  if (header.state !== "declared" || header.signature !== "PE") {
    state.pdbFailed += 1;
    return;
  }
  state.pdbExamined += 1;
  try {
    recordPdbResult(
      state,
      await inspectPeCodeViewFromReader(
        { size: handle.size, readRange },
        header.offset,
      ),
      imagePath,
    );
  } catch {
    state.pdbFailed += 1;
  }
};

const examinePdb = async (
  filePath: string,
  expectedSha256: string | undefined,
  state: ScanState,
  { signal, resources, maxFileBytes }: ScanContext,
): Promise<void> => {
  if (state.pdbAttempts >= PDB_READ_LIMIT) {
    state.pdbFailed += 1;
    return;
  }
  state.pdbAttempts += 1;
  try {
    await withStableArtifactHandle(
      filePath,
      maxFileBytes,
      {
        retainBytes: (size) => Math.min(size, 4096),
        signal,
        resourceScope: resources,
      },
      async (handle) => {
        if (expectedSha256 !== undefined && handle.sha256 !== expectedSha256)
          throw new ArtifactReaderFailure(
            "integrity",
            `Member changed during acquisition: ${filePath}`,
            { integrityCheck: "member-identity" },
          );
        await readPdbFromHandle(state, handle, filePath);
      },
    );
  } catch (cause) {
    rethrowReadFailure(cause);
    state.pdbFailed += 1;
    pushLimitation(state, `Could not read PE debug records from ${filePath}.`);
  }
};

const readOccurrence = async (
  input: ConsumeInput,
  occurrence: InventoryOccurrence,
  ordinals: ReadonlyMap<string, number>,
  containers: Map<string, OpenContainer>,
  byId: Map<string, InventoryOccurrence>,
  formatOf: (occurrence: InventoryOccurrence) => string,
  nodeSha: Map<string, string>,
  state: ScanState,
  budget: number,
): Promise<MemberRead> => {
  const parent =
    occurrence.parent_occurrence_id === null
      ? undefined
      : byId.get(occurrence.parent_occurrence_id);
  const packaged = packageAncestor(occurrence, byId, formatOf);
  const container = packaged ?? parent;
  const containerFormat = container === undefined ? null : formatOf(container);
  const extractable =
    containerFormat !== null && EXTRACTABLE.has(containerFormat);
  const compressed =
    occurrence.compressed_size !== null && occurrence.compressed_size > 0;
  const located = occurrence.source_location;
  if (
    extractable &&
    container !== undefined &&
    containerFormat !== null &&
    (compressed || located === null)
  ) {
    const containerPath = diskPath(input, container, byId, formatOf);
    if (containerPath === null) return { kind: "unread" };
    return readContainerMember(
      input,
      container,
      containerPath,
      containerFormat,
      shaOf(container, nodeSha),
      shaOf(occurrence, nodeSha),
      occurrence,
      ordinals,
      containers,
      budget,
      state,
    );
  }
  if (located !== null && !compressed && parent !== undefined) {
    if (
      parent.parent_occurrence_id === null &&
      located.offset >= 0 &&
      input.snapshot !== null &&
      located.offset + located.length <= input.snapshot.length
    )
      return fitAllowance(
        input.snapshot.subarray(
          located.offset,
          located.offset + located.length,
        ),
        budget,
      );
    if (
      parent.parent_occurrence_id === null &&
      located.offset >= 0 &&
      input.inventoryMembers?.readRootRange !== undefined &&
      input.inventoryMembers.rootSize !== undefined &&
      located.offset + located.length <= input.inventoryMembers.rootSize
    ) {
      if (located.length > budget) {
        const prefix = await input.inventoryMembers.readRootRange(
          located.offset,
          Math.min(located.length, MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES),
          input.signal,
        );
        return overAllowance(prefix);
      }
      return fitAllowance(
        await input.inventoryMembers.readRootRange(
          located.offset,
          located.length,
          input.signal,
        ),
        budget,
      );
    }
    const parentPath = diskPath(input, parent, byId, formatOf);
    if (parentPath !== null) {
      const bytes = await readSpan(
        parentPath,
        located.offset,
        Math.min(located.length, budget),
        state,
        input,
        (message) => pushLimitation(state, message),
      );
      if (bytes === null) return { kind: "unread" };
      return located.length > budget
        ? overAllowance(bytes)
        : { kind: "bytes", bytes };
    }
  }
  const filePath = diskPath(input, occurrence, byId, formatOf);
  if (filePath === null) {
    const bound = readBoundEntry(
      input,
      occurrence,
      shaOf(occurrence, nodeSha),
      budget,
      state,
    );
    if (bound === undefined) return { kind: "unread" };
    try {
      return await bound;
    } catch (cause) {
      rethrowReadFailure(cause);
      pushLimitation(state, `Could not read ${occurrence.logical_path}.`);
      return { kind: "unread" };
    }
  }
  if (filePath === input.path) {
    if (input.snapshot !== null) return fitAllowance(input.snapshot, budget);
    if (
      input.inventoryMembers?.readRootRange !== undefined &&
      input.inventoryMembers.readRootBytes !== undefined &&
      input.inventoryMembers.rootSize !== undefined
    ) {
      if (budget < input.inventoryMembers.rootSize) {
        const prefix = await input.inventoryMembers.readRootRange(
          0,
          Math.min(
            input.inventoryMembers.rootSize,
            MAX_RELEASE_EXPOSURE_MEMBER_PROBE_BYTES,
          ),
          input.signal,
        );
        return overAllowance(prefix);
      }
      return fitAllowance(
        await input.inventoryMembers.readRootBytes(
          input.maxFileBytes,
          input.signal,
        ),
        budget,
      );
    }
  }
  return readDiskMember(
    filePath,
    budget,
    shaOf(occurrence, nodeSha),
    state,
    input,
    (message) => pushLimitation(state, message),
  );
};

type EmbeddedPackageProbe =
  | { readonly kind: "package"; readonly format: PackageFormat }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" };

const embeddedPackageFormat = async (
  filePath: string,
  nativeFormat: NativeFormat,
  state: ScanState,
  context: ScanContext,
  location: string,
  expectedSha256?: string,
): Promise<EmbeddedPackageProbe> => {
  try {
    return await withMemberDescriptor(filePath, context, async (source) => {
      if (source.initial.size > context.maxFileBytes) {
        pushLimitation(
          state,
          `Did not probe ${location} for an embedded package because it exceeds ${String(context.maxFileBytes)} bytes.`,
        );
        return { kind: "unreadable" };
      }
      const probes = new ArtifactEmbeddedFormatProbes(
        filePath,
        source,
        context.signal,
      );
      const classified = await classifyEmbeddedExecutablePackage(
        probes,
        nativeFormat,
        context.signal,
      );
      if (classified.status === "present")
        return { kind: "package", format: classified.package.format };
      if (classified.status === "unknown") {
        for (const limitation of classified.limitations)
          pushLimitation(state, `${location}: ${limitation}`);
        return { kind: "unreadable" };
      }
      if (expectedSha256 !== undefined) {
        const digest = await hashStableRootArtifactHandle(
          filePath,
          source.handle,
          source.initial,
          context.signal,
        );
        if (digest.sha256 !== expectedSha256)
          throw new ArtifactReaderFailure(
            "integrity",
            `Member changed during acquisition: ${filePath}`,
            { integrityCheck: "member-identity" },
          );
      }
      return { kind: "absent" };
    });
  } catch (cause) {
    rethrowReadFailure(cause);
    pushLimitation(
      state,
      `Could not probe ${location} for an embedded package.`,
    );
    return { kind: "unreadable" };
  }
};

const embeddedPackageFormatOfBytes = async (
  bytes: Buffer,
  member: MemberView,
  nativeFormat: NativeFormat,
  state: ScanState,
  context: ScanContext,
): Promise<EmbeddedPackageProbe> => {
  try {
    const root = await mkdtemp(join(tmpdir(), "rea-release-member-"));
    const owner: ArtifactResourceOwner = {
      kind: "lease",
      resource: root,
      lease: { release: () => rm(root, { force: true, recursive: true }) },
    };
    let settled: Result<EmbeddedPackageProbe, unknown>;
    try {
      const filePath = join(root, "member");
      await writeFile(filePath, bytes, { flag: "wx", mode: 0o600 });
      settled = ok(
        await embeddedPackageFormat(
          filePath,
          nativeFormat,
          state,
          context,
          member.location,
        ),
      );
    } catch (cause) {
      settled = err(cause);
    }
    const removal = await context.resources.release(owner);
    if (removal.kind === "failed")
      throw context.resources.cleanupFailure(
        settled.ok
          ? { kind: "completed" }
          : { kind: "failed", cause: settled.error },
        [removal],
      );
    if (!settled.ok) throw settled.error;
    return settled.value;
  } catch (cause) {
    rethrowReadFailure(cause);
    pushLimitation(
      state,
      `Could not probe ${member.location} for an embedded package.`,
    );
    return { kind: "unreadable" };
  }
};

const probePackagedImage = async (
  state: ScanState,
  member: MemberView,
  nativeFormat: NativeFormat,
  context: ScanContext,
): Promise<Extract<MemberRead, { kind: "bytes" }> | null> => {
  const bytesReadBefore = state.memberBytesRead;
  const allowance = context.maxFileBytes - state.packagedProbeBytes;
  const image = allowance > 0 ? await member.read(allowance) : null;
  if (image?.kind !== "bytes") {
    state.packagedProbeBytes += Math.min(
      Math.max(allowance, 0),
      state.memberBytesRead - bytesReadBefore,
    );
    state.unprobedImages += 1;
    noteUnexaminedPackage(state);
    pushLimitation(
      state,
      `Did not probe ${member.location} for an embedded package.`,
    );
    return null;
  }
  state.packagedProbeBytes += image.bytes.length;
  const probe = await embeddedPackageFormatOfBytes(
    image.bytes,
    member,
    nativeFormat,
    state,
    context,
  );
  if (probe.kind === "unreadable") noteUnexaminedPackage(state);
  else if (probe.kind === "package")
    noteNestedPackage(state, probe.format, member.location);
  return nativeFormat === "pe" &&
    image.bytes.length <= MAX_RELEASE_EXPOSURE_PACKAGED_PE_BYTES
    ? image
    : null;
};

const scanEmbeddedPackage = async (
  input: ConsumeInput,
  occurrence: InventoryOccurrence,
  filePath: string,
  nativeFormat: NativeFormat,
  containers: Map<string, OpenContainer>,
  state: ScanState,
): Promise<void> => {
  if (state.embeddedProbes >= EMBEDDED_PROBE_LIMIT) {
    noteUnexaminedPackage(state);
    state.unprobedImages += 1;
    pushLimitation(
      state,
      `Stopped probing native images for embedded packages after ${String(EMBEDDED_PROBE_LIMIT)} files.`,
    );
    return;
  }
  state.embeddedProbes += 1;
  const probe = await embeddedPackageFormat(
    filePath,
    nativeFormat,
    state,
    input,
    filePath,
    state.nativeDigests.get(filePath),
  );
  if (probe.kind === "unreadable") {
    noteUnexaminedPackage(state);
    return;
  }
  if (probe.kind === "absent") return;
  state.formats.add(probe.format);
  await scanUnexpandedContainer(
    input,
    occurrence,
    filePath,
    probe.format,
    containers,
    state,
    state.nativeDigests.get(filePath),
  );
};

const scanUnexpandedContainer = async (
  input: ConsumeInput,
  occurrence: InventoryOccurrence,
  filePath: string,
  format: PackageFormat,
  containers: Map<string, OpenContainer>,
  state: ScanState,
  expectedSha256: string | undefined,
): Promise<void> => {
  let listing: ContainerListing;
  try {
    const container = await openContainer(
      containers,
      occurrence.occurrence_id,
      filePath,
      format,
      expectedSha256,
      state,
      input.signal,
    );
    if (container === null) {
      noteUnexaminedPackage(state);
      return;
    }
    listing = await listContainer(container, state, input.signal, (entry) =>
      noteUnlistedEntry(state, entry),
    );
  } catch (cause) {
    rethrowReadFailure(cause);
    noteUnexaminedPackage(state);
    pushLimitation(state, `Could not list ${filePath}.`);
    return;
  }
  for (const entry of listing.entries) {
    if (isAborted(input.signal)) throw cancelledBy(OPERATION, input.signal);
    const location = `${filePath}/${entry.path}`;
    if (hasCompanionName(entry.path)) state.companionPaths.add(location);
    noteUnfollowedMapLink(state, entry.kind, entry.path, location);
    if (entry.kind !== "file") continue;
    const stated = ownerStatedKind(entry.formatMetadata);
    await examineMember(state, input, {
      logical: entry.path,
      format: stated === "javascript" ? "javascript-bundle" : "file",
      kind: stated ?? "file",
      kindStated: stated !== null,
      encrypted: entry.encrypted,
      declaredSize: entry.declaredSize,
      location,
      packageFormat: format,
      read: (budget) =>
        readListedEntry(
          containers.get(occurrence.occurrence_id),
          entry,
          filePath,
          budget,
          state,
          input.signal,
        ),
    });
  }
};

const noteUnexaminedPackage = (state: ScanState): void => {
  state.unreadable += 1;
  state.coverageUnknown = true;
};

const noteNestedPackage = (
  state: ScanState,
  format: PackageFormat,
  location: string,
): void => {
  state.formats.add(format);
  noteUnexaminedPackage(state);
  pushLimitation(state, `Nested package ${location} was not expanded.`);
};

const probeNestedAsar = (
  state: ScanState,
  location: string,
  bytes: Buffer,
  complete: boolean,
): boolean => {
  const observed = createAsarHeaderSignatureProbe(
    state.asarHeaderAdmission,
  ).write(bytes);
  if (observed.state === "matched") return true;
  if (
    observed.state === "limit" ||
    (observed.state === "pending" &&
      !complete &&
      observed.extents !== undefined)
  ) {
    noteUnexaminedPackage(state);
    pushLimitation(
      state,
      `Could not decide whether ${location} holds an ASAR within the header admission.`,
    );
  }
  return false;
};

const readListedEntry = async (
  container: OpenContainer | undefined,
  entry: ArtifactEntry,
  filePath: string,
  budget: number,
  state: ScanState,
  signal: AbortSignal | undefined,
): Promise<MemberRead> => {
  if (container === undefined) return { kind: "unread" };
  try {
    return await readEntryBytes(container.reader, entry, budget, state, signal);
  } catch (cause) {
    rethrowReadFailure(cause);
    pushLimitation(state, `Could not read ${entry.path} from ${filePath}.`);
    return { kind: "unread" };
  }
};

const readBoundEntry = (
  input: ConsumeInput,
  occurrence: InventoryOccurrence,
  memberSha256: string | undefined,
  budget: number,
  state: ScanState,
): Promise<MemberRead> | undefined => {
  const bound = input.inventoryMembers?.entryForOccurrence(
    occurrence.occurrence_id,
  );
  if (bound === undefined) return undefined;
  if (
    bound.entry.kind !== "file" ||
    bound.reader instanceof DirectoryArtifactReader
  )
    return Promise.resolve({ kind: "unread" });
  return readEntryBytes(
    bound.reader,
    bound.entry,
    budget,
    state,
    input.signal,
    bound.entry.unpacked === true && memberSha256 !== undefined
      ? {
          sha256: memberSha256,
          changed: `ASAR member changed before interpretation: ${occurrence.logical_path}`,
        }
      : undefined,
  );
};

const readContainerMember = async (
  input: ConsumeInput,
  parent: InventoryOccurrence,
  parentPath: string,
  parentFormat: string,
  expectedSha256: string | undefined,
  memberSha256: string | undefined,
  occurrence: InventoryOccurrence,
  ordinals: ReadonlyMap<string, number>,
  containers: Map<string, OpenContainer>,
  budget: number,
  state: ScanState,
): Promise<MemberRead> => {
  const format = asPackageFormat(parentFormat);
  if (format === null) return { kind: "unread" };
  try {
    const bound = readBoundEntry(
      input,
      occurrence,
      memberSha256,
      budget,
      state,
    );
    if (bound !== undefined) return await bound;
    const container = await openContainer(
      containers,
      parent.occurrence_id,
      parentPath,
      format,
      expectedSha256,
      state,
      input.signal,
    );
    if (container === null) return { kind: "unread" };
    const { byPath } = await listContainer(container, state, input.signal);
    const entry = byPath.get(entryPath(occurrence, parent))?.[
      ordinals.get(occurrence.occurrence_id) ?? 0
    ];
    if (entry === undefined || entry.kind !== "file") return { kind: "unread" };
    return await readEntryBytes(
      container.reader,
      entry,
      budget,
      state,
      input.signal,
      entry.unpacked === true && memberSha256 !== undefined
        ? {
            sha256: memberSha256,
            changed: `ASAR member changed before interpretation: ${occurrence.logical_path}`,
          }
        : undefined,
    );
  } catch (cause) {
    rethrowReadFailure(cause);
    pushLimitation(state, `Could not read ${occurrence.logical_path}.`);
    return { kind: "unread" };
  }
};

const openContainer = async (
  containers: Map<string, OpenContainer>,
  id: string,
  filePath: string,
  format: PackageFormat,
  expectedSha256: string | undefined,
  state: ScanState,
  signal: AbortSignal | undefined,
): Promise<OpenContainer | null> => {
  let container = containers.get(id);
  if (container === undefined) {
    if (containers.size >= OPEN_CONTAINER_LIMIT) {
      pushLimitation(
        state,
        `Stopped opening package readers after ${String(OPEN_CONTAINER_LIMIT)} containers.`,
      );
      return null;
    }
    if (signal?.aborted) throw cancelledBy(OPERATION, signal);
    const reader = createArtifactReader(filePath, format, {
      environment: process.env,
      unreadableDirectories: "omit",
      asarHeaderAdmission: state.asarHeaderAdmission,
    });
    if (reader === undefined) return null;
    container = {
      path: filePath,
      reader,
      unverifiedSha256: expectedSha256,
      listing: null,
    };
    containers.set(id, container);
  }
  if (container.unverifiedSha256 !== undefined) {
    await container.reader.prepareContainer?.(
      container.unverifiedSha256,
      signal,
    );
    container.unverifiedSha256 = undefined;
  }
  return container;
};

const listContainer = async (
  container: OpenContainer,
  state: ScanState,
  signal: AbortSignal | undefined,
  onPastCap?: (entry: ArtifactEntry) => void,
): Promise<ContainerListing> => {
  if (container.listing !== null) return container.listing;
  const listed: ArtifactEntry[] = [];
  const byPath = new Map<string, ArtifactEntry[]>();
  const traversal = new ArtifactTraversalObservation();
  let count = 0;
  let truncated = false;
  for await (const entry of traversal.entries(container.reader, signal)) {
    count += 1;
    if (count > CONTAINER_LIST_LIMIT) {
      if (!truncated) {
        truncated = true;
        state.coverageUnknown = true;
        pushLimitation(
          state,
          `Stopped listing a package after ${String(CONTAINER_LIST_LIMIT)} entries.`,
        );
      }
      onPastCap?.(entry);
      continue;
    }
    listed.push(entry);
    const key = logicalPathNfc(entry.path).replace(/\/+$/u, "");
    appendToMapList(byPath, key, entry);
  }
  const coverage = traversal.snapshot();
  if (coverage.status === "unknown") state.coverageUnknown = true;
  for (const limitation of coverage.limitations)
    pushLimitation(state, limitation);
  const listing = { entries: listed, byPath };
  container.listing = listing;
  return listing;
};

const readEntryBytes = async (
  reader: ArtifactReader,
  entry: ArtifactEntry,
  budget: number,
  state: ScanState,
  signal: AbortSignal | undefined,
  expected?: ExpectedMemberDigest,
): Promise<MemberRead> => {
  const stream = await reader.open(entry, signal);
  return readStreamBounded(stream, budget, state, signal, expected);
};

const listSiblings = async (
  directory: string,
  state: ScanState,
  { signal, resources, siblingCleanup }: ScanContext,
): Promise<readonly Dirent[]> => {
  let owner: OwnedDirectoryHandle;
  try {
    owner = new OwnedDirectoryHandle(await opendir(directory));
  } catch {
    noteIncompleteSiblings(state);
    return [];
  }
  const entries: Dirent[] = [];
  let listed: Result<boolean, unknown>;
  try {
    let truncated = false;
    for (;;) {
      if (signal?.aborted) throw cancelledBy(OPERATION, signal);
      const entry = await owner.handle.read();
      if (entry === null) break;
      if (entries.length >= SIBLING_LIST_LIMIT) {
        truncated = true;
        break;
      }
      entries.push(entry);
    }
    listed = ok(truncated);
  } catch (cause) {
    listed = err(cause);
  }
  const attempt = await resources.release({
    kind: "directory-handle",
    resource: `directory beside the selected file: ${directory}`,
    handle: owner,
  });
  if (attempt.kind === "failed") siblingCleanup.push(attempt);
  if (!listed.ok && listed.error instanceof AnalysisError) throw listed.error;
  if (!listed.ok || listed.value) noteIncompleteSiblings(state);
  return entries;
};

const noteIncompleteSiblings = (state: ScanState): void => {
  state.skippedCompanions += 1;
  pushLimitation(
    state,
    "The directory beside the selected file could not be listed completely.",
  );
};

const scanSiblings = async (
  input: ConsumeInput,
  state: ScanState,
): Promise<void> => {
  const directory = dirname(input.path);
  const own = basename(input.path);
  for (const entry of await listSiblings(directory, state, input)) {
    if (isAborted(input.signal)) throw cancelledBy(OPERATION, input.signal);
    if (entry.name === own) continue;
    const sibling = appendCallerPath(directory, entry.name);
    if (hasCompanionName(entry.name)) {
      state.companionPaths.add(sibling);
      continue;
    }
    if (!entry.name.toLowerCase().endsWith(".map")) continue;
    if (isJavaScriptSourceMapName(entry.name)) continue;
    if (claimMapTarget(state, sibling) || isScriptTarget(state, sibling))
      continue;
    if (entry.isSymbolicLink()) {
      state.skippedCompanions += 1;
      continue;
    }
    if (!entry.isFile()) continue;
    await classifySiblingMap(sibling, state, input);
  }
};

const classifySiblingMap = async (
  sibling: string,
  state: ScanState,
  input: ConsumeInput,
): Promise<void> => {
  const { hasSlot, bytes } = chargeMapRead(state);
  const loaded = await readDiskMember(
    sibling,
    bytes,
    undefined,
    state,
    input,
    (message) => pushLimitation(state, message),
  );
  if (loaded.kind === "unread") {
    state.skippedCompanions += 1;
    return;
  }
  const prefix = loaded.kind === "bytes" ? loaded.bytes : loaded.prefix;
  if (loaded.kind === "bytes" && hasSlot && parsesAsSourceMap(loaded.bytes))
    return;
  if (
    prefix !== null &&
    sniffNativeFormat(
      prefix,
      loaded.kind === "bytes" ? prefix.length : null,
    ) !== null
  )
    return;
  if (prefix !== null && hasNodeShebang(prefix)) return;
  const pe =
    prefix === null
      ? "other"
      : peHeaderState(prefix, loaded.kind === "bytes" ? prefix.length : null);
  if (
    prefix === null ||
    pe === "unexamined" ||
    pe === "malformed" ||
    mayHaveSourceMapPrefix(prefix) ||
    nodeShebang(prefix) === undefined
  )
    state.skippedCompanions += 1;
  else noteLinkerMapGuess(state, sibling);
};

const noteUnfollowedMapLink = (
  state: ScanState,
  kind: string,
  logical: string,
  location: string,
): void => {
  if (kind !== "symlink") return;
  if (
    !isSourceMap(logical, "file") &&
    !canDeclareMap({ kind: "file", logical })
  )
    return;
  recordMemberCompletion(state, location, { map: true, script: true });
  state.skippedMaps += 1;
  if (isSourceMap(logical, "file") && !isJavaScriptSourceMapName(logical))
    state.skippedCompanions += 1;
};

const noteUnlistedEntry = (state: ScanState, entry: ArtifactEntry): void => {
  noteUnfollowedMapLink(state, entry.kind, entry.path, entry.path);
  if (entry.kind !== "file") return;
  if (entry.encrypted) state.unreadable += 1;
  if (isSourceMap(entry.path, "file")) {
    noteUnreadMap(state, namedMapReference(entry.path, entry.path), null);
    state.skippedText += 1;
  } else if (isText(entry.path, "file")) state.skippedText += 1;
};

const pushSample = (samples: string[], value: string): void => {
  if (
    value.length === 0 ||
    samples.includes(value) ||
    samples.length >= MAX_RELEASE_EXPOSURE_SAMPLES
  )
    return;
  samples.push(value);
};

const pushLimitation = (state: ScanState, message: string): void => {
  if (!state.limitations.retains(message)) state.limitations.push(message);
};
