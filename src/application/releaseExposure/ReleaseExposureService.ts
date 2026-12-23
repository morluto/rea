import { boundedList } from "../../domain/boundedList.js";
import { basename, dirname, posix, win32 } from "node:path";

import { ArtifactReaderFailure } from "../../resources/index.js";
import { appendCallerPath } from "../../filesystem/callerPath.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { DesktopApplicationService } from "../artifacts/DesktopApplicationService.js";
import type { ElectronFuseService } from "../electron/ElectronFuseService.js";
import type { GoBinaryService } from "../go/GoBinaryService.js";
import type { RustBinaryService } from "../rust/RustBinaryService.js";
import { parseAnalysisInput } from "../AnalysisInput.js";
import { completeProviderEvidence } from "../ProviderOperationExecution.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { providerCleanupErrorFromCloseRejections } from "../../domain/analysisErrorCleanup.js";
import {
  AnalysisCancelledError,
  AnalysisOutputError,
  cancelledBy,
  targetFailureOfKind,
} from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { desktopApplicationSchema } from "../../domain/desktopApplication.js";
import { desktopPathConventions } from "../../domain/nativeConvention.js";
import {
  electronFuseReportSchema,
  type ElectronFuseReport,
} from "../../domain/electron/electronFuses.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import { recognizeEvidence } from "../../domain/evidenceValidation.js";
import { evidenceSubjectFormatSchema } from "../../domain/evidenceSubject.js";
import { goBinarySchema } from "../../domain/go/goBinary.js";
import { RELEASE_EXPOSURE_PROVIDER } from "../../domain/investigationProviders.js";
import {
  scanCredentialMarkers,
  type CredentialMarkerHit,
} from "../../domain/releaseExposureCredentialMarkers.js";
import {
  assembleReleaseExposureReport,
  auditReleaseExposureInputSchema,
  MAX_RELEASE_EXPOSURE_NATIVE_IMAGES,
  nativeImagesMayBeUnread,
  RELEASE_EXPOSURE_FUSE_SUBJECTS,
  RELEASE_EXPOSURE_OPERATION,
  type FuseImageFact,
  type MetadataImageFact,
  type ReleaseExposureFuseCandidate,
  type ReleaseExposureNativeImage,
  type ReleaseExposureOwnerFacts,
  type ReleaseExposureScan,
} from "../../domain/releaseExposure.js";
import { err, ok, type Result } from "../../domain/result.js";
import { goBuildPaths } from "../../domain/releaseExposureGoPaths.js";
import { rustBinarySchema } from "../../domain/rust/rustBinary.js";
import type { ReleaseExposurePort } from "../../ports/releaseExposure/ReleaseExposurePort.js";
import { errorMessage } from "../../kernel/errorMessage.js";

export interface ReleaseExposureOwners {
  readonly reader: ReleaseExposurePort;
  readonly electronFuses: Pick<ElectronFuseService, "inspect" | "close">;
  readonly desktop: Pick<DesktopApplicationService, "inspect" | "close">;
  readonly goBinaries: Pick<GoBinaryService, "inspect" | "close">;
  readonly rustBinaries: Pick<RustBinaryService, "inspect" | "close">;
}

export class ReleaseExposureService {
  constructor(private readonly owners: ReleaseExposureOwners) {}

  #closing: Promise<void> | undefined;

  close(): Promise<void> {
    this.#closing ??= Promise.resolve()
      .then(() => this.#closeOwners())
      .finally(() => {
        this.#closing = undefined;
      });
    return this.#closing;
  }

  async #closeOwners(): Promise<void> {
    const owners = [
      ["reader", () => this.owners.reader.close()],
      ["electron fuses", () => this.owners.electronFuses.close()],
      ["desktop", () => this.owners.desktop.close()],
      ["go binaries", () => this.owners.goBinaries.close()],
      ["rust binaries", () => this.owners.rustBinaries.close()],
    ] as const;
    const settled = await Promise.allSettled(
      owners.map(async ([, close]) => close()),
    );
    const failures = settled.flatMap((result, index) => {
      const owner = owners[index];
      if (result.status !== "rejected" || owner === undefined) return [];
      return [{ owner: owner[0], cause: result.reason }];
    });
    if (failures.length > 0) throw ownerCloseFailure(failures);
  }

  async inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const input = parseAnalysisInput(
      RELEASE_EXPOSURE_OPERATION,
      rawInput,
      auditReleaseExposureInputSchema,
      options?.signal,
    );
    if (!input.ok) return input;
    if (options?.signal?.aborted)
      return err(cancelledBy(RELEASE_EXPOSURE_OPERATION, options.signal));
    const markerHits: CredentialMarkerHit[] = [];
    let omittedMarkerHits = 0;
    const interrupted: { scan?: ReleaseExposureScan } = {};
    const scanned = await this.owners.reader.inspect(
      input.value,
      options,
      (text, location) => {
        const markers = scanCredentialMarkers(text, location);
        markerHits.push(...markers.hits);
        omittedMarkerHits += markers.omitted_hits;
      },
      (scan) => {
        interrupted.scan = scan;
      },
    );
    if (!scanned.ok && interrupted.scan === undefined) return scanned;
    const scan = scanned.ok ? scanned.value : interrupted.scan;
    if (scan === undefined)
      throw new Error("Release exposure scan produced no result.");
    const owned = await this.#owners(
      scan,
      options,
      scanned.ok ? undefined : scanned.error,
    );
    let report;
    try {
      report = assembleReleaseExposureReport(owned.scan, {
        ...owned.facts,
        credential_markers: {
          hits: markerHits,
          omitted_hits: omittedMarkerHits,
        },
      });
    } catch (cause) {
      return err(
        owned.stopped ??
          new AnalysisOutputError(
            RELEASE_EXPOSURE_OPERATION,
            "Release exposure report did not match its schema.",
            { cause },
          ),
      );
    }
    const format = evidenceSubjectFormatSchema.safeParse(scan.subject.format);
    const evidence = createEvidence(
      {
        path: scan.subject.path,
        sha256: scan.subject.sha256,
        format: format.success ? format.data : "file",
      },
      RELEASE_EXPOSURE_PROVIDER,
      {
        operation: RELEASE_EXPOSURE_OPERATION,
        parameters: {
          path: input.value.path,
          max_file_bytes: input.value.max_file_bytes,
        },
        result: report,
        confidence: "observed",
        authority: "shipped-artifact",
        limitations: report.limitations,
        locations: [
          {
            kind: "artifact-path",
            path: scan.target.selected_path,
          },
        ],
      },
    );
    if (owned.stopped !== undefined)
      return err(withAuditPartial(owned.stopped, evidence));
    return completeProviderEvidence(evidence, options?.signal);
  }

  async #owners(
    scan: ReleaseExposureScan,
    options: ExecutionOptions | undefined,
    interrupted?: AnalysisError,
  ): Promise<OwnerOutcome> {
    const stopped: { error?: AnalysisError } = {};
    if (interrupted !== undefined) stopped.error = interrupted;
    const settle = async <Fact>(
      read: () => Promise<Result<Fact, AnalysisError>>,
      notRun: Fact,
      present: (value: Evidence) => Fact,
    ): Promise<Fact> => {
      if (stopped.error !== undefined) return notRun;
      const result = await read();
      if (result.ok) return result.value;
      stopped.error = result.error;
      const completed = completedOwnerEvidence(result.error);
      return completed === undefined ? notRun : present(completed);
    };
    const desktop = await settle(
      () => this.#desktopFamily(scan, options),
      { family: "unknown", reason: OWNER_NOT_RUN, archivePaths: [] },
      (value) =>
        desktopFamily(value, scan.target.kind, scan.target.selected_path),
    );
    const prepared = limitNativeSample(
      scan,
      desktop.archivePaths,
      desktop.family === "unknown",
    );
    const digests = new Map(
      scan.native_images.flatMap((image) =>
        image.sha256 === undefined ? [] : [[image.path, image.sha256] as const],
      ),
    );
    const fuseImages: CollectedFuseImage[] = [];
    const seenFusePaths = new Set<string>();
    for (const candidate of prepared.scan.fuse_candidates) {
      if (seenFusePaths.has(candidate.path)) continue;
      seenFusePaths.add(candidate.path);
      const image = await settle(
        () => this.#fuseImage(candidate, digests, options),
        {
          kind: "failed",
          role: candidate.role,
          path: candidate.path,
          reason: OWNER_NOT_RUN,
        },
        (value) => fuseImageFact(candidate, digests, value),
      );
      fuseImages.push(image);
      if (image.inventoriedBundleFile !== undefined)
        seenFusePaths.add(image.inventoriedBundleFile);
    }
    const family = fuseImagesRuleOutElectron(
      desktop.family,
      prepared.scan,
      fuseImages,
    )
      ? ({ family: "not_electron", reason: null } as const)
      : desktop;
    const goImages: MetadataImageFact[] = [];
    const rustImages: MetadataImageFact[] = [];
    for (const image of prepared.scan.native_images) {
      const notRun = failedMetadata(OWNER_NOT_RUN, image.path);
      const collect = (
        read: () => Promise<Result<Evidence, AnalysisError>>,
        project: (value: Evidence) => MetadataImageFact,
      ) =>
        settle<MetadataImageFact>(
          async () =>
            image.format === "mach-o-universal"
              ? ok({
                  kind: "failed",
                  path: image.path,
                  reason: "universal Mach-O needs an architecture",
                })
              : this.#metadata(image.path, options, read, project),
          notRun,
          (value) => ({ ...project(value), path: image.path }),
        );
      goImages.push(
        await collect(
          () =>
            this.owners.goBinaries.inspect(
              { path: image.path, detail: "complete" },
              options,
            ),
          goMetadata(image),
        ),
      );
      rustImages.push(
        await collect(
          () => this.owners.rustBinaries.inspect({ path: image.path }, options),
          rustMetadata(image),
        ),
      );
    }
    return {
      scan:
        stopped.error === undefined
          ? prepared.scan
          : {
              ...prepared.scan,
              limitations: [...prepared.scan.limitations, OWNER_NOT_RUN],
            },
      facts: {
        electron_family: family.family,
        electron_family_reason: family.reason,
        electron_executable_included: prepared.electronExecutableIncluded,
        electron_host_paths: prepared.electronHostPaths,
        ...(family.family === "electron" && desktop.layoutsComplete === false
          ? { electron_layouts_complete: false }
          : {}),
        fuse_images: fuseImages,
        go_images: goImages,
        rust_images: rustImages,
      },
      stopped: stopped.error,
    };
  }

  async #desktopFamily(
    scan: ReleaseExposureScan,
    options: ExecutionOptions | undefined,
  ): Promise<Result<DesktopFamilyFact, AnalysisError>> {
    if (scan.target.kind === "asar")
      return ok({
        family: "unknown",
        reason:
          "A selected ASAR does not include the Electron executable that holds the fuses. Select the application instead.",
        archivePaths: [],
      });
    if (scan.target.kind !== "app" && scan.target.kind !== "directory")
      return ok({ family: "not_a_directory", reason: null, archivePaths: [] });
    try {
      const result = await this.owners.desktop.inspect(
        { path: scan.target.selected_path },
        options,
      );
      if (!result.ok) {
        if (stopsAudit(result.error)) return err(result.error);
        return ok({
          family: "unknown",
          reason: result.error.message,
          archivePaths: [],
        });
      }
      return ok(
        desktopFamily(
          result.value,
          scan.target.kind,
          scan.target.selected_path,
        ),
      );
    } catch (cause) {
      if (cause instanceof AnalysisError && stopsAudit(cause))
        return err(cause);
      return ok({
        family: "unknown",
        reason: errorMessage(cause),
        archivePaths: [],
      });
    }
  }

  async #fuseImage(
    candidate: ReleaseExposureFuseCandidate,
    digests: ReadonlyMap<string, string>,
    options: ExecutionOptions | undefined,
  ): Promise<Result<CollectedFuseImage, AnalysisError>> {
    let result: Result<Evidence, AnalysisError>;
    try {
      result = await this.owners.electronFuses.inspect(
        { path: candidate.path },
        options,
      );
    } catch (cause) {
      if (cause instanceof AnalysisError && stopsAudit(cause))
        return err(cause);
      return ok({
        kind: "failed",
        role: candidate.role,
        path: candidate.path,
        reason: errorMessage(cause),
      });
    }
    if (!result.ok) {
      if (stopsAudit(result.error)) return err(result.error);
      if (
        targetFailureOfKind(result.error, "unsupported", "unrecognized") !==
        undefined
      )
        return ok({
          kind: "unsupported",
          role: candidate.role,
          path: candidate.path,
        });
      return ok({
        kind: "failed",
        role: candidate.role,
        path: candidate.path,
        reason: result.error.message,
      });
    }
    return ok(fuseImageFact(candidate, digests, result.value));
  }

  async #metadata(
    path: string,
    options: ExecutionOptions | undefined,
    run: () => Promise<Result<Evidence, AnalysisError>>,
    present: (value: Evidence) => MetadataImageFact,
  ): Promise<Result<MetadataImageFact, AnalysisError>> {
    if (options?.signal?.aborted)
      return err(cancelledBy(RELEASE_EXPOSURE_OPERATION, options.signal));
    try {
      const result = await run();
      if (!result.ok) {
        if (stopsAudit(result.error)) return err(result.error);
        const form = targetFailureOfKind(
          result.error,
          "unsupported",
          "unrecognized",
        );
        if (
          form !== undefined &&
          !(form.kind === "unsupported" && form.undecodedContent)
        )
          return ok({ kind: "unsupported", path });
        return ok(failedMetadata(result.error.message, path));
      }
      return ok({ ...present(result.value), path });
    } catch (cause) {
      if (cause instanceof AnalysisError && stopsAudit(cause))
        return err(cause);
      return ok(failedMetadata(errorMessage(cause), path));
    }
  }
}

const OWNER_NOT_RUN =
  "The audit was cancelled or stopped on unfinished cleanup before this reader ran. Its checks are unknown.";
const IMAGE_CHANGED =
  "The file changed after inventory, so its findings were not attached.";

interface OwnerOutcome {
  readonly scan: ReleaseExposureScan;
  readonly facts: Omit<ReleaseExposureOwnerFacts, "credential_markers">;
  readonly stopped: AnalysisError | undefined;
}

const completedOwnerEvidence = (error: AnalysisError): Evidence | undefined => {
  const partial = recognizeEvidence(error.partialObservation);
  return partial.ok ? partial.value : undefined;
};

interface CollectedFuseImage extends FuseImageFact {
  readonly inventoriedBundleFile?: string;
}

const fuseImageFact = (
  candidate: ReleaseExposureFuseCandidate,
  digests: ReadonlyMap<string, string>,
  value: Evidence,
): CollectedFuseImage => {
  const report = electronFuseReportSchema.safeParse(value.normalized_result);
  if (!report.success)
    return {
      kind: "failed",
      role: candidate.role,
      path: candidate.path,
      reason: "Electron fuse report did not match its schema.",
    };
  const bundleFile =
    candidate.role === "app-bundle"
      ? report.data.artifact.resolved_path
      : undefined;
  const expected = digests.get(bundleFile ?? candidate.path);
  if (digests.size > 0 && expected !== report.data.artifact.sha256)
    return {
      kind: "failed",
      role: candidate.role,
      path: candidate.path,
      reason: IMAGE_CHANGED,
    };
  return {
    kind: "report",
    role: candidate.role,
    path: candidate.path,
    ...(bundleFile !== undefined && expected !== undefined
      ? { inventoriedBundleFile: bundleFile }
      : {}),
    implications: fuseImplications(report.data),
  };
};

const goMetadata =
  (image: ReleaseExposureNativeImage) =>
  (value: Evidence): MetadataImageFact => {
    const report = goBinarySchema.safeParse(value.normalized_result);
    if (!report.success)
      return failedMetadata("Go build metadata did not match its schema.");
    if (imageChanged(image, report.data.artifact.sha256))
      return failedMetadata(IMAGE_CHANGED);
    if (report.data.build_info === null) return { kind: "absent" };
    const extracted = goBuildPaths(report.data.build_info.module, image.format);
    return {
      kind: "paths",
      paths: extracted.paths,
      complete:
        report.data.build_info.module.complete && !extracted.ambiguousLinkerR,
      limitations: extracted.ambiguousLinkerR
        ? [
            ...report.data.limitations,
            "A GNU linker -R operand with an ELF runtime token may name either a symbol file or a runtime search path; its build-host applicability is unknown.",
          ]
        : report.data.limitations,
    };
  };

const rustMetadata =
  (image: ReleaseExposureNativeImage) =>
  (value: Evidence): MetadataImageFact => {
    const report = rustBinarySchema.safeParse(value.normalized_result);
    if (!report.success)
      return failedMetadata(
        "Rust dependency metadata did not match its schema.",
      );
    if (imageChanged(image, report.data.artifact.sha256))
      return failedMetadata(IMAGE_CHANGED);
    if (report.data.auditable_metadata === null) return { kind: "absent" };
    return {
      kind: "packages",
      packages: report.data.auditable_metadata.packages.map(
        (item) => item.name,
      ),
    };
  };

const stopsAudit = (error: AnalysisError): boolean =>
  error instanceof AnalysisCancelledError || error.cleanupIncomplete;

const withAuditPartial = (
  error: AnalysisError,
  report: Evidence,
): AnalysisError => {
  if (
    error instanceof AnalysisCancelledError &&
    error.partialObservation !== undefined &&
    !error.carriesCleanup
  )
    return cancelledBy(RELEASE_EXPOSURE_OPERATION, error, {
      partialObservation: report,
    });
  error.partialObservation = report;
  return error;
};

const ownerCloseFailure = (
  failures: readonly { readonly owner: string; readonly cause: unknown }[],
): unknown => {
  const [first] = failures;
  if (failures.length === 1 && first !== undefined) return first.cause;
  return providerCleanupErrorFromCloseRejections(
    RELEASE_EXPOSURE_PROVIDER.id,
    failures.map(({ cause }) => ({
      cause,
      cleanupOwner:
        cause instanceof AnalysisError && cause.carriesCleanup
          ? cause
          : undefined,
      ...(cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined
        ? { unconfirmedResources: cause.cleanup.resources }
        : {}),
    })),
    {
      failures: failures.map(({ owner, cause }) => ({
        owner,
        failure:
          cause instanceof AnalysisError
            ? projectAnalysisError(cause)
            : {
                message: errorMessage(cause),
              },
      })),
    },
    {
      message: `Release exposure cleanup failed: ${failures.map(({ owner }) => owner).join(", ")}.`,
      operation: RELEASE_EXPOSURE_OPERATION,
    },
  );
};

const imageChanged = (
  image: ReleaseExposureNativeImage,
  sha256: string,
): boolean => image.sha256 !== undefined && image.sha256 !== sha256;

const fuseImplications = (
  report: ElectronFuseReport,
): NonNullable<FuseImageFact["implications"]> => {
  const decided = report.runtime_implications.map((item) => ({
    subject: item.subject,
    outcome: item.outcome,
  }));
  if (report.slices.every((slice) => slice.sentinels.length === 0))
    return decided;
  const decides = (subject: string, slice: number, offset: number): boolean =>
    report.runtime_implications.some(
      (item) =>
        item.subject === subject &&
        item.slice_index === slice &&
        item.sentinel_offset === offset,
    );
  const undecided = RELEASE_EXPOSURE_FUSE_SUBJECTS.filter((subject) =>
    report.slices.some(
      (slice) =>
        slice.sentinels.length === 0 ||
        slice.sentinels.some(
          (sentinel) =>
            !decides(subject, slice.index, sentinel.sentinel_offset),
        ),
    ),
  );
  return [
    ...decided,
    ...undecided.map((subject) => ({ subject, outcome: "unknown" })),
  ];
};

const failedMetadata = (reason: string, path?: string): MetadataImageFact => ({
  kind: "failed",
  reason,
  ...(path === undefined ? {} : { path }),
});

interface ArchiveBasis {
  readonly path: string;
  readonly application: {
    readonly folder: string;
    readonly layout: string;
  } | null;
}

interface DesktopFamilyFact {
  readonly family: ReleaseExposureOwnerFacts["electron_family"];
  readonly reason: string | null;
  readonly archivePaths: readonly ArchiveBasis[];
  readonly layoutsComplete?: boolean;
}

const callerPath = (
  localPath: string,
  canonicalRoot: string,
  selectedPath: string,
): string => {
  if (canonicalRoot === selectedPath) return localPath;
  if (localPath === canonicalRoot) return selectedPath;
  const separator = localPath.charAt(canonicalRoot.length);
  if (
    localPath.startsWith(canonicalRoot) &&
    (separator === "/" || separator === "\\")
  )
    return appendCallerPath(
      selectedPath,
      localPath.slice(canonicalRoot.length + 1),
      separator === "\\" ? "win32" : "linux",
    );
  return localPath;
};

const desktopFamily = (
  evidence: Evidence,
  targetKind: ReleaseExposureScan["target"]["kind"],
  selectedPath: string,
): DesktopFamilyFact => {
  const report = desktopApplicationSchema.safeParse(evidence.normalized_result);
  if (!report.success)
    return {
      family: "unknown",
      reason: "Desktop application report did not match its schema.",
      archivePaths: [],
    };
  const electron = report.data.candidates.find(
    (candidate) => candidate.family === "electron",
  );
  if (electron !== undefined) {
    const files = new Map(
      report.data.files.map((file) => [file.file_id, file]),
    );
    const partial = report.data.coverage.status === "partial";
    return {
      family: "electron",
      reason: partial ? "Desktop application coverage is partial." : null,
      layoutsComplete: !partial,
      archivePaths: electron.basis_file_ids.flatMap((id) => {
        const file = files.get(id);
        if (file === undefined) return [];
        const path = callerPath(
          file.local_path,
          report.data.root.canonical_path,
          selectedPath,
        );
        const application = desktopPathConventions(
          file.path,
        ).electronApplication;
        let folder = path;
        let layout = file.path;
        for (let level = 0; level < (application?.depth ?? 0); level++) {
          folder = nativeDirname(folder);
          layout = posix.dirname(layout);
        }
        return [
          {
            path,
            application: application === null ? null : { folder, layout },
          },
        ];
      }),
    };
  }
  if (report.data.coverage.status === "partial")
    return {
      family: "unknown",
      reason: "Desktop application coverage is partial.",
      archivePaths: [],
    };
  if (
    targetKind === "app" &&
    !report.data.files.some(
      (file) => desktopPathConventions(file.path).electronFramework,
    )
  )
    return { family: "not_electron", reason: null, archivePaths: [] };
  return {
    family: "unknown",
    reason:
      "No resources/app.asar or resources/app Electron layout was found, and no fuse read has ruled out Electron.",
    archivePaths: [],
  };
};

const fuseImagesRuleOutElectron = (
  family: DesktopFamilyFact["family"],
  scan: ReleaseExposureScan,
  images: readonly FuseImageFact[],
): boolean =>
  family === "unknown" &&
  scan.target.kind === "directory" &&
  images.length > 0 &&
  !nativeImagesMayBeUnread(scan) &&
  images.every(
    (image) => image.kind === "report" && image.implications?.length === 0,
  );

const WINDOWS_ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/u;
const nativeDirname = (path: string): string =>
  WINDOWS_ABSOLUTE_PATH.test(path) ? win32.dirname(path) : dirname(path);
const nativeBasename = (path: string): string =>
  WINDOWS_ABSOLUTE_PATH.test(path) ? win32.basename(path) : basename(path);

const limitNativeSample = (
  scan: ReleaseExposureScan,
  basisPaths: readonly ArchiveBasis[],
  familyUndecided: boolean,
): {
  readonly scan: ReleaseExposureScan;
  readonly electronExecutableIncluded: boolean;
  readonly electronHostPaths: readonly string[];
} => {
  const ranked = electronExecutableRank(scan.native_images, basisPaths);
  const preferred: ReleaseExposureNativeImage[] = [];
  const remaining: ReleaseExposureNativeImage[] = [];
  for (const image of scan.native_images) {
    if (ranked.has(image.path)) preferred.push(image);
    else remaining.push(image);
  }
  preferred.sort(
    (left, right) =>
      (ranked.get(left.path) ?? 0) - (ranked.get(right.path) ?? 0),
  );
  const { items: kept, omitted: omittedNative } = boundedList(
    [...preferred, ...remaining],
    MAX_RELEASE_EXPOSURE_NATIVE_IMAGES,
  );
  const keptPaths = new Set(kept.map((image) => image.path));
  const hostsAmong = (
    images: readonly ReleaseExposureNativeImage[],
  ): ReleaseExposureNativeImage[] => {
    const named: ReleaseExposureNativeImage[] = [];
    const rankedImages: ReleaseExposureNativeImage[] = [];
    for (const image of images) {
      const rank = ranked.get(image.path);
      if (rank === undefined) continue;
      rankedImages.push(image);
      if (rank < ANY_SIBLING_RANK) named.push(image);
    }
    return named.length > 0 ? named : rankedImages;
  };
  const hostRead = (hosts: readonly ReleaseExposureNativeImage[]): boolean => {
    const candidates = hostsAmong(hosts);
    const named = candidates.some(
      (image) =>
        (ranked.get(image.path) ?? ANY_SIBLING_RANK) < ANY_SIBLING_RANK,
    );
    return (
      (named || scan.coverage !== "unknown") &&
      candidates.length > 0 &&
      candidates.every((image) => keptPaths.has(image.path))
    );
  };
  const selectedRead = keptPaths.has(scan.target.selected_path);
  const bundleRead =
    scan.target.kind === "app" ||
    scan.fuse_candidates.some((candidate) => candidate.role === "app-bundle");
  const layoutSet = new Set<string>();
  const settledLayouts = new Set<string>();
  for (const basis of basisPaths) {
    if (basis.application === null) continue;
    const { folder, layout } = basis.application;
    layoutSet.add(folder);
    if (
      (bundleRead && layout === "Contents") ||
      (selectedRead && layout === ".")
    )
      settledLayouts.add(folder);
  }
  const layouts = [...layoutSet];
  const keptByLayout = new Map<string, ReleaseExposureNativeImage[]>();
  for (const folder of layouts) {
    keptByLayout.set(folder, []);
  }
  let missedOutsideHost = scan.coverage === "unknown";
  const outside: ReleaseExposureNativeImage[] = [];
  if (layouts.length === 0) {
    if (!missedOutsideHost)
      missedOutsideHost = scan.native_images.some(
        (image) => !keptPaths.has(image.path),
      );
    outside.push(...kept);
  } else {
    for (const image of kept) {
      let inAnyLayout = false;
      for (const folder of layouts) {
        if (inLayout(folder, image.path)) {
          inAnyLayout = true;
          keptByLayout.get(folder)!.push(image);
        }
      }
      if (!inAnyLayout) outside.push(image);
    }
    if (!missedOutsideHost && omittedNative > 0) {
      for (const image of scan.native_images) {
        if (keptPaths.has(image.path)) continue;
        if (!layouts.some((folder) => inLayout(folder, image.path))) {
          missedOutsideHost = true;
          break;
        }
      }
    }
  }
  const electronExecutableIncluded =
    layouts.length === 0
      ? (bundleRead && !missedOutsideHost) ||
        selectedRead ||
        hostRead(preferred)
      : !missedOutsideHost &&
        layouts.every(
          (folder) =>
            settledLayouts.has(folder) ||
            hostRead(preferred.filter((image) => inLayout(folder, image.path))),
        );
  const outsideHosts = hostsAmong(outside);
  const unnamedHosts =
    outsideHosts.length === 0 && (layouts.length > 0 || familyUndecided)
      ? outside
      : outsideHosts;
  const hosts = [
    ...unnamedHosts,
    ...layouts.flatMap((folder) => {
      const found = hostsAmong(keptByLayout.get(folder)!);
      const framework = found.filter((image) =>
        inMacFramework(folder, image.path),
      );
      return framework.length > 0 ? framework : found;
    }),
  ];
  return {
    electronExecutableIncluded,
    electronHostPaths: hosts.map((image) => image.path),
    scan: {
      ...scan,
      native_images: kept,
      fuse_candidates: [
        ...scan.fuse_candidates.filter(
          (candidate) => candidate.role === "app-bundle",
        ),
        ...kept.map((image) => ({
          path: image.path,
          role: "native-image" as const,
        })),
      ],
      omitted: [
        ...scan.omitted.filter((item) => item.subject !== "native images"),
        ...(omittedNative > 0
          ? [
              {
                subject: "native images",
                count: omittedNative,
                reason: `Only ${String(MAX_RELEASE_EXPOSURE_NATIVE_IMAGES)} native images are passed to language and fuse readers.`,
              },
            ]
          : []),
      ],
    },
  };
};

const ANY_SIBLING_RANK = 2;
const DOTTED_SIBLING_RANK = 3;
const SHARED_LIBRARY_NAME = /\.(?:dll|dylib|node|so(?:\.\d+)*)$/iu;

const electronExecutableRank = (
  images: readonly ReleaseExposureNativeImage[],
  basisPaths: readonly ArchiveBasis[],
): Map<string, number> => {
  const imagePaths = new Set(images.map((image) => image.path));
  const ranked = new Map<string, number>();
  const remember = (path: string, score: number) => {
    const previous = ranked.get(path);
    if (previous === undefined || score < previous) ranked.set(path, score);
  };
  for (const basis of basisPaths) {
    if (imagePaths.has(basis.path)) remember(basis.path, 0);
    if (basis.application === null) continue;
    const { folder } = basis.application;
    const bundle = macBundleName(folder);
    const folderName = (bundle ?? nativeBasename(folder)).toLowerCase();
    for (const image of images) {
      if (!inLayout(folder, image.path)) continue;
      const name = nativeBasename(image.path);
      const lower = name.toLowerCase();
      if (bundle !== null && lower === "electron framework")
        remember(image.path, 0);
      else if (lower === folderName || lower === `${folderName}.exe`)
        remember(image.path, 0);
      else if (lower === "electron" || lower === "electron.exe")
        remember(image.path, 1);
      else if (lower.endsWith(".exe") || !name.includes("."))
        remember(image.path, ANY_SIBLING_RANK);
      else if (!SHARED_LIBRARY_NAME.test(name))
        remember(image.path, DOTTED_SIBLING_RANK);
    }
  }
  return ranked;
};

const macBundleName = (folder: string): string | null => {
  if (WINDOWS_ABSOLUTE_PATH.test(folder) || basename(folder) !== "Contents")
    return null;
  const bundle = basename(dirname(folder));
  return bundle.toLowerCase().endsWith(".app") ? bundle.slice(0, -4) : null;
};

const MAC_ELECTRON_FRAMEWORK = "Frameworks/Electron Framework.framework/";

const inLayout = (folder: string, path: string): boolean => {
  if (nativeDirname(path) === folder) return true;
  if (macBundleName(folder) === null) return false;
  return dirname(path) === `${folder}/MacOS` || inMacFramework(folder, path);
};

const inMacFramework = (folder: string, path: string): boolean =>
  macBundleName(folder) !== null &&
  path.startsWith(`${folder}/${MAC_ELECTRON_FRAMEWORK}`);
