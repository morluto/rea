import {
  assertArtifactReadActive,
  ArtifactReaderFailure,
  copyArtifactEntry,
  assertProducedEntry,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOptions,
  streamChunkToBuffer,
  readArtifactFileChunks,
  ArtifactFileSource,
} from "../resources/index.js";
import { addAbortListener } from "node:events";
import type { FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";

import type { ArtifactCommand } from "../domain/artifactGraph.js";
import {
  XcrunCommandRunner,
  type NativeCommandRunner,
} from "../providers/NativeCommandRunner.js";
import type { MachoSlice } from "../domain/apple/dylibResolution.js";
import {
  machoArchitectureFamily,
  machoKnownArm32Subtype,
} from "../domain/apple/machoCpuIdentity.js";
import {
  readMachoImage,
  type ReadAt,
} from "../domain/apple/machoLoadCommandReader.js";
import { fatUnaccountedBytes } from "../domain/apple/machoContainer.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import type { ArtifactIntegrityPolicyName } from "../domain/artifactIntegrityPolicy.js";
import {
  lipoDescribesCpu,
  parseLipoOutputResult,
  LipoFieldRetentionError,
  type LipoArchitecture,
} from "../domain/apple/lipo.js";
import { RetryableClose } from "../kernel/RetryableClose.js";

type FatPlacedSlice = Parameters<typeof fatUnaccountedBytes>[2][number];

/** lipo reports alignment in bytes; a FAT row declares its power of two. */
const alignmentExponent = (alignment: number | null): number | null => {
  if (alignment === null || alignment <= 0) return null;
  const exponent = Math.log2(alignment);
  return Number.isInteger(exponent) ? exponent : null;
};

/** Read-only universal Mach-O slice reader backed by native lipo metadata. */
export class MachOSliceArtifactReader implements ArtifactReader {
  readonly format = "file" as const;
  #command: ArtifactCommand | undefined;
  readonly #source: ArtifactFileSource;
  readonly #entries = new Map<string, ArtifactEntry>();
  readonly #enumerations = new Set<AsyncGenerator<ArtifactEntry, void>>();
  readonly #pendingOpens = new Set<Promise<Readable>>();
  readonly #streams = new Map<
    Readable,
    { readonly source: Readable; readonly completion: Promise<unknown> }
  >();
  #closed = false;
  readonly #closeAttempt = new RetryableClose();
  /** Coverage of the latest enumeration, reported when its iterator ends. */
  #coverage: ArtifactReaderTraversal = { status: "complete", limitations: [] };

  constructor(
    private readonly path: string,
    environment: Readonly<NodeJS.ProcessEnv>,
    private readonly runner: NativeCommandRunner = new XcrunCommandRunner(
      environment,
    ),
    source?: StableRegularFileDescriptor,
    /** Caller choice when lipo's slice records disagree with the FAT table. */
    private readonly integrity: ArtifactIntegrityPolicyName = "fail",
  ) {
    this.#source = new ArtifactFileSource(path, "Universal Mach-O", source);
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    const enumeration = this.#readEntries(signal);
    this.#enumerations.add(enumeration);
    try {
      yield* enumeration;
      this.#assertOpen(signal);
      // Every FAT slice is listed. A disagreement with lipo fails the
      // traversal unless the caller chose to record it.
      options?.onCoverage?.({
        status: this.#coverage.status,
        limitations: [...this.#coverage.limitations],
      });
    } finally {
      this.#enumerations.delete(enumeration);
    }
  }

  async *#readEntries(
    signal?: AbortSignal,
  ): AsyncGenerator<ArtifactEntry, void> {
    this.#assertOpen(signal);
    this.#entries.clear();
    this.#coverage = { status: "complete", limitations: [] };
    const source = await this.#ensureSource();
    await this.#source.readSelectedPath();
    this.#assertOpen(signal);
    const command = this.runner.run(
      "lipo",
      ["-detailed_info", this.path],
      signal === undefined ? {} : { signal },
    );
    const captured = await command;
    if (!captured.ok)
      throw new ArtifactReaderFailure(
        captured.error.reason === "cancelled" ? "cancelled" : "unavailable",
        captured.error.detail === null
          ? "lipo could not enumerate universal Mach-O slices"
          : `lipo could not enumerate universal Mach-O slices: ${captured.error.detail}`,
        {
          cause: captured.error,
          ...(captured.error.cleanupFailure === null &&
          captured.error.cleanupResources.length === 0
            ? {}
            : {
                cleanup: {
                  reason:
                    captured.error.cleanupFailure ??
                    "Native command cleanup remains unverified",
                  resources: [...captured.error.cleanupResources],
                },
              }),
        },
      );
    this.#assertOpen(signal);
    this.#command = {
      tool: captured.value.tool,
      arguments: ["-detailed_info", "$ARTIFACT"],
      tool_version: captured.value.toolVersion,
      executable_sha256: captured.value.executableSha256,
      exit_code: captured.value.exitCode,
      effects: ["read"],
    };
    await this.#source.readSelectedPath();
    const fileSize = source.initial.size;
    const parsed = parseLipoOutputResult(captured.value.stdout, this.path);
    if (!parsed.ok)
      throw new ArtifactReaderFailure(
        parsed.error instanceof LipoFieldRetentionError ? "limit" : "io",
        `lipo did not produce readable architecture records: ${parsed.error.message}`,
        {
          cause: parsed.error,
          ...(parsed.error instanceof LipoFieldRetentionError
            ? { boundary: "memory" as const }
            : {}),
        },
      );
    const lipo = parsed.value;
    const { architectures } = lipo;
    const structural = await readStructuralSlices(
      source.handle,
      fileSize,
      signal,
    );
    await this.#source.readSelectedPath();
    this.#assertOpen(signal);
    if (
      structural.status === "failed" &&
      structural.failure.kind !== "unsupported"
    )
      throw new ArtifactReaderFailure(
        "integrity",
        `Mach-O structural slice index is ${structural.failure.kind}: ${structural.failure.detail}`,
        {
          integrityCheck:
            structural.failure.kind === "changed"
              ? "read-coverage"
              : "layout-consistency",
        },
      );
    // A valid universal binary can hold slices REA cannot index, such as
    // big-endian PowerPC. lipo's own ranges still inventory every slice.
    if (
      structural.status === "failed" &&
      architectures.some(
        ({ file_offset, size }) => file_offset === null || size === null,
      )
    )
      throw new ArtifactReaderFailure(
        "unavailable",
        `Mach-O structural slice index is unsupported: ${structural.failure.detail}`,
      );
    // lipo is an independent witness of the FAT table. Under
    // record-and-continue a disagreement is recorded and REA's own FAT parse,
    // when available, is the authority for slice identity and ranges.
    const disagreements: string[] = [];
    const disagree = (message: string): void => {
      if (this.integrity === "fail")
        throw new ArtifactReaderFailure("integrity", message, {
          integrityCheck: "layout-consistency",
        });
      disagreements.push(message);
    };
    const hiddenArchitectures = architectures.filter(({ hidden }) => hidden);
    const visibleArchitectures = architectures.filter(({ hidden }) => !hidden);
    if (
      lipo.hiddenArchitectureCount !== null &&
      lipo.hiddenArchitectureCount !== hiddenArchitectures.length
    )
      disagree(
        "lipo hidden architecture count disagrees with its architecture rows",
      );
    if (
      lipo.declaredArchitectureCount !== null &&
      lipo.declaredArchitectureCount !== visibleArchitectures.length
    )
      disagree(
        "lipo declared architecture count disagrees with its visible rows",
      );
    if (
      (hiddenArchitectures.length > 0 ||
        (lipo.hiddenArchitectureCount ?? 0) > 0) &&
      structural.status !== "parsed"
    )
      throw new ArtifactReaderFailure(
        "unavailable",
        "Apple hidden ARM64 slice could not be verified against the FAT table",
      );
    const slices = structural.status === "parsed" ? structural.slices : null;
    const tableEnd = structural.fatTableEnd;
    const hiddenSlices =
      structural.status === "parsed" ? (structural.hiddenSlices ?? []) : [];
    const matchingSlices = new Map<LipoArchitecture, MachoSlice>();
    const unmatchedRowLimitations: string[] = [];
    if (slices !== null) {
      if (
        slices.length !== visibleArchitectures.length ||
        hiddenSlices.length !== hiddenArchitectures.length ||
        (hiddenArchitectures.length > 0 &&
          (lipo.declaredArchitectureCount === null ||
            lipo.hiddenArchitectureCount === null)) ||
        (lipo.declaredArchitectureCount !== null &&
          lipo.declaredArchitectureCount !== slices.length) ||
        (lipo.hiddenArchitectureCount !== null &&
          lipo.hiddenArchitectureCount !== hiddenSlices.length)
      )
        disagree(
          "lipo declared and hidden architecture counts disagree with the Mach-O FAT table",
        );
      for (const [reportedRows, observedRows] of [
        [visibleArchitectures, slices],
        [hiddenArchitectures, hiddenSlices],
      ] as const) {
        const unmatched = [...observedRows];
        for (const reported of reportedRows) {
          const match = unmatched.findIndex((observed) =>
            lipoMatchesSlice(reported, observed, observedRows.length === 1),
          );
          if (match < 0) {
            disagree(
              `lipo slice metadata disagrees with the Mach-O FAT table: ${reported.name} (cputype=${reported.cpu_type ?? "unknown"}, cpusubtype=${reported.cpu_subtype ?? "unknown"}, offset=${reported.file_offset ?? "unknown"}, size=${reported.size ?? "unknown"}, alignment=${reported.alignment ?? "unknown"})`,
            );
            // The row has no slice to carry its retained field evidence.
            unmatchedRowLimitations.push(...lipoRowEvidence(reported));
            continue;
          }
          const [observed] = unmatched.splice(match, 1);
          if (observed !== undefined) matchingSlices.set(reported, observed);
        }
      }
    }
    if (disagreements.length > 0 && slices !== null) {
      // The slice list came from one source and another source contradicted it, so a
      // slice the chosen source omits cannot be reported: the enumeration is not known
      // to be complete.
      this.#coverage = {
        status: "unknown",
        limitations: [
          `Integrity limitation: lipo slice metadata disagrees with the Mach-O FAT table (${disagreements.join("; ")}). Slices were enumerated from REA's FAT table parse; lipo's ranges were not used.`,
          ...unmatchedRowLimitations,
        ],
      };
      const matchedRows = new Map(
        Array.from(matchingSlices, ([reported, observed]) => [
          observed,
          reported,
        ]),
      );
      const names = new Set<string>();
      for (const slice of [...slices, ...hiddenSlices]) {
        this.#assertOpen(signal);
        const reported = matchedRows.get(slice);
        yield this.#sliceEntry(
          uniqueSliceName(
            reported?.name ?? structuralSliceName(slice),
            slice.slice_offset,
            names,
          ),
          slice.slice_offset,
          slice.slice_size,
          fileSize,
          // lipo's ranges are not used, but its retained field evidence for a
          // matched row still describes this slice.
          reported === undefined ? [] : lipoRowEvidence(reported),
        );
      }
      this.#recordUnaccountedBytes(
        tableEnd,
        fileSize,
        [...slices, ...hiddenSlices].map((slice) => ({
          offset: slice.slice_offset,
          size: slice.slice_size,
          alignmentExponent: slice.fat_alignment_exponent,
        })),
      );
      return;
    }
    // Without a FAT parse, lipo's rows are the only slice list; a count
    // disagreement means a slice may be missing from them.
    if (disagreements.length > 0)
      this.#coverage = {
        status: "unknown",
        limitations: [
          `Integrity limitation: lipo's architecture counts disagree with its own records (${disagreements.join("; ")}). No structural FAT parse was available, so slice ranges are based on lipo's records and the slice list may be incomplete.`,
        ],
      };
    const placed: FatPlacedSlice[] = [];
    for (const architecture of architectures) {
      this.#assertOpen(signal);
      const structuralSlice = matchingSlices.get(architecture);
      const offset = architecture.file_offset ?? structuralSlice?.slice_offset;
      const sliceSize = architecture.size ?? structuralSlice?.slice_size;
      if (offset === undefined || sliceSize === undefined)
        throw new ArtifactReaderFailure(
          "integrity",
          "lipo omitted a universal slice byte range",
          { integrityCheck: "layout-consistency" },
        );
      placed.push({
        offset,
        size: sliceSize,
        alignmentExponent:
          structuralSlice?.fat_alignment_exponent ??
          alignmentExponent(architecture.alignment),
      });
      yield this.#sliceEntry(architecture.name, offset, sliceSize, fileSize, [
        ...architecture.limitations,
        ...(structural.status === "not-mach-o"
          ? [
              "Structural Mach-O facts were unavailable; slice range is based on lipo output.",
            ]
          : structural.status === "failed"
            ? [
                `Structural Mach-O facts were unsupported (${structural.failure.detail}); slice range is based on lipo output.`,
              ]
            : []),
        ...(architecture.file_offset === null || architecture.size === null
          ? [
              architecture.fields.offset.kind === "uninterpretable" ||
              architecture.fields.size.kind === "uninterpretable"
                ? "Slice range was derived from structural Mach-O facts because lipo's range declarations could not all be interpreted."
                : "Slice range was derived from structural Mach-O facts because lipo omitted it.",
            ]
          : []),
        ...lipoCpuSourceLimitations(architecture),
      ]);
    }
    this.#recordUnaccountedBytes(tableEnd, fileSize, placed);
  }

  /** Keep coverage unknown when bytes lie outside the FAT table and every slice. */
  #recordUnaccountedBytes(
    tableEnd: number | undefined,
    fileSize: number,
    slices: readonly FatPlacedSlice[],
  ): void {
    const unaccounted = fatUnaccountedBytes(tableEnd, fileSize, slices);
    if (tableEnd !== undefined && unaccounted.firstOffset === null) return;
    const limitations = [...this.#coverage.limitations];
    if (tableEnd === undefined)
      limitations.push(
        "The FAT table extent is unknown; bytes before the first slice could not be accounted for.",
      );
    if (unaccounted.firstOffset !== null)
      limitations.push(
        `${String(unaccounted.bytes)} byte(s) in ${String(unaccounted.ranges)} range(s), the first at offset ${String(unaccounted.firstOffset)}, lie outside the FAT table, every slice and its alignment padding and were not exposed as entries.`,
      );
    this.#coverage = { status: "unknown", limitations };
  }

  /** Inventory one slice range after checking it lies within the artifact. */
  #sliceEntry(
    name: string,
    offset: number,
    sliceSize: number,
    fileSize: number,
    limitations: readonly string[],
  ): ArtifactEntry {
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(sliceSize) ||
      offset < 0 ||
      sliceSize <= 0 ||
      !Number.isSafeInteger(offset + sliceSize) ||
      offset + sliceSize > fileSize
    )
      throw new ArtifactReaderFailure(
        "integrity",
        `Mach-O slice range is outside the artifact: ${name}`,
        { integrityCheck: "layout-consistency" },
      );
    const entry: ArtifactEntry = {
      path: `slices/${name}`,
      kind: "slice",
      declaredSize: sliceSize,
      compressedSize: null,
      executable: true,
      encrypted: false,
      byteOffset: offset,
      declaredIntegrity: null,
      unpacked: false,
      limitations: [...limitations],
      adapterKey: `${String(offset)}:${String(sliceSize)}`,
    };
    this.#entries.set(entry.adapterKey, copyArtifactEntry(entry));
    return entry;
  }

  open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    const operation = this.#open(entry, signal);
    this.#pendingOpens.add(operation);
    const release = () => this.#pendingOpens.delete(operation);
    void operation.then(release, release);
    return operation;
  }

  async #open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    if (signal?.aborted === true)
      return Promise.reject(
        new ArtifactReaderFailure("cancelled", "Mach-O slice read cancelled", {
          cause: signal.reason,
        }),
      );
    const produced = this.#entries.get(entry.adapterKey);
    assertProducedEntry(
      entry,
      produced,
      "Mach-O slice entry metadata does not match this reader's inventory",
    );
    const offset = produced.byteOffset;
    const size = produced.declaredSize;
    if (
      offset === null ||
      size === null ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(size) ||
      offset < 0 ||
      size <= 0
    )
      throw new ArtifactReaderFailure(
        "integrity",
        "Invalid Mach-O slice byte range",
        { integrityCheck: "layout-consistency" },
      );
    const source = await this.#ensureSource();
    await this.#source.readSelectedPath();
    if (this.#closed)
      throw new ArtifactReaderFailure(
        "unavailable",
        "Universal Mach-O reader is closed",
      );
    if (
      !Number.isSafeInteger(offset + size) ||
      offset + size > source.initial.size
    )
      throw new ArtifactReaderFailure(
        "integrity",
        `Mach-O slice range is outside the artifact: ${entry.path}`,
        { integrityCheck: "layout-consistency" },
      );
    const sourceStream = readArtifactFileChunks(source.handle, {
      start: offset,
      end: offset + size - 1,
      ...(signal === undefined ? {} : { signal }),
    });
    const verifySource = () => this.#source.readSelectedPath();
    let validatingSource = false;
    const completionFailure = (): ArtifactReaderFailure | undefined => {
      const coverage = sourceStream.readCoverage();
      if (coverage.kind !== "complete")
        return new ArtifactReaderFailure(
          "integrity",
          `Mach-O slice read coverage is incomplete: ${entry.path}`,
          { integrityCheck: "read-coverage" },
        );
      if (coverage.bytes !== BigInt(size))
        return new ArtifactReaderFailure(
          "integrity",
          `Mach-O slice size disagrees with lipo metadata: ${entry.path}`,
          { integrityCheck: "declared-size" },
        );
      if (signal?.aborted)
        return new ArtifactReaderFailure(
          "cancelled",
          "Mach-O slice read cancelled",
          { cause: signal.reason },
        );
      return undefined;
    };
    const output = Readable.from(
      (async function* () {
        try {
          for await (const raw of sourceStream) {
            const chunk = streamChunkToBuffer(raw);
            if (
              sourceStream.readCoverage().kind === "complete" &&
              signal?.aborted
            ) {
              const failure = completionFailure();
              if (failure !== undefined) throw failure;
            }
            yield chunk;
          }
        } catch (cause: unknown) {
          if (cause instanceof ArtifactReaderFailure) throw cause;
          throw new ArtifactReaderFailure(
            "integrity",
            `Could not read Mach-O slice range: ${entry.path}`,
            { cause, integrityCheck: "read-coverage" },
          );
        }
        validatingSource = true;
        const failure = completionFailure();
        if (failure !== undefined) throw failure;
        try {
          await verifySource();
          assertArtifactReadActive(signal);
        } finally {
          validatingSource = false;
        }
      })(),
    );
    output.on("error", () => undefined);
    const completion = Promise.all(
      [sourceStream, output].map(
        (stream) =>
          new Promise<void>((resolve) => stream.once("close", resolve)),
      ),
    );
    this.#streams.set(output, { source: sourceStream, completion });
    void completion.then(() => this.#streams.delete(output));
    const onSourceError = (cause: unknown): void => {
      const completedCancellation =
        cause instanceof ArtifactReaderFailure &&
        cause.reason === "cancelled" &&
        sourceStream.readCoverage().kind === "complete" &&
        !validatingSource
          ? completionFailure()
          : undefined;
      output.destroy(
        completedCancellation ??
          (cause instanceof ArtifactReaderFailure
            ? cause
            : new ArtifactReaderFailure(
                "integrity",
                `Could not read Mach-O slice range: ${entry.path}`,
                { cause, integrityCheck: "read-coverage" },
              )),
      );
    };
    sourceStream.on("error", onSourceError);
    sourceStream.once("close", () =>
      sourceStream.removeListener("error", onSourceError),
    );
    const onAbort = (): void => {
      if (
        sourceStream.readCoverage().kind === "complete" &&
        (sourceStream.errored === null ||
          (sourceStream.errored instanceof ArtifactReaderFailure &&
            sourceStream.errored.reason === "cancelled")) &&
        !validatingSource &&
        !output.destroyed
      ) {
        const failure = completionFailure();
        if (failure !== undefined) output.destroy(failure);
      }
    };
    const abortListener =
      signal === undefined || signal.aborted
        ? undefined
        : addAbortListener(signal, onAbort);
    output.once("close", () => {
      abortListener?.[Symbol.dispose]();
      if (!sourceStream.destroyed) sourceStream.destroy();
    });
    if (signal?.aborted) onAbort();
    return output;
  }

  provenance(): readonly ArtifactCommand[] {
    return this.#command === undefined ? [] : [structuredClone(this.#command)];
  }

  async close(): Promise<void> {
    this.#closed = true;
    return this.#closeAttempt.run(() => this.#releaseResources());
  }

  async #releaseResources(): Promise<void> {
    for (const [output, { source }] of this.#streams) {
      output.destroy(
        new ArtifactReaderFailure(
          "unavailable",
          "Universal Mach-O reader closed",
        ),
      );
      source.destroy();
    }
    const outcomes = await Promise.allSettled([
      // Failed opens remain their caller's primary result, not a cleanup error.
      Promise.allSettled(this.#pendingOpens),
      ...Array.from(this.#enumerations, (enumeration) => enumeration.return()),
      ...Array.from(this.#streams.values(), ({ completion }) => completion),
    ]);
    this.#enumerations.clear();
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason as unknown] : [],
    );
    let cleanup: ArtifactReaderFailure["cleanup"];
    try {
      const failures = (await this.runner.retryCleanup?.()) ?? [];
      if (failures.length > 0)
        cleanup = {
          reason: failures
            .map(
              ({ reason, resources }) => `${resources.join(", ")}: ${reason}`,
            )
            .join("; "),
          resources: [
            ...new Set(failures.flatMap(({ resources }) => resources)),
          ],
        };
    } catch (cause: unknown) {
      cleanup = ArtifactReaderFailure.cleanupObservation(
        cause,
        "native-command-process-cleanup",
      );
    }
    for (const cause of failures)
      cleanup = {
        reason: [
          cleanup?.reason,
          ArtifactReaderFailure.cleanupObservation(cause, this.path).reason,
        ]
          .filter((reason) => reason !== undefined)
          .join("; "),
        resources: [...new Set([...(cleanup?.resources ?? []), this.path])],
      };
    try {
      await this.#source.close();
    } catch (cause: unknown) {
      if (cleanup === undefined) throw cause;
      throw ArtifactReaderFailure.withCleanup(cause, cleanup);
    }
    if (cleanup !== undefined)
      throw new ArtifactReaderFailure(
        "unavailable",
        "Universal Mach-O reader cleanup remains incomplete",
        { cleanup },
      );
  }

  #assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#closed)
      throw new ArtifactReaderFailure(
        "unavailable",
        "Universal Mach-O reader is closed",
      );
  }

  async #ensureSource(): Promise<StableRegularFileDescriptor> {
    if (this.#closed)
      throw new ArtifactReaderFailure(
        "unavailable",
        "Universal Mach-O reader is closed",
      );
    const source = await this.#source.read();
    if (this.#closed)
      throw new ArtifactReaderFailure(
        "unavailable",
        "Universal Mach-O reader closed during source acquisition",
      );
    return source;
  }
}

/** lipo CPU declarations REA retained as text because it could not normalize them. */
const lipoCpuSourceLimitations = (architecture: LipoArchitecture): string[] => [
  ...(architecture.cpu_type !== null && architecture.cpu_type_code === null
    ? [
        `lipo CPU type is retained as unnormalized source text: ${architecture.cpu_type}`,
      ]
    : []),
  ...(architecture.cpu_subtype !== null &&
  architecture.cpu_subtype_code === null
    ? [
        `lipo CPU subtype is retained as unnormalized source text: ${architecture.cpu_subtype}${architecture.capabilities === null ? "" : `; capabilities ${architecture.capabilities}`}`,
      ]
    : []),
];

/**
 * Every source fact one lipo row carries beyond the ranges REA replaced:
 * its uninterpretable fields and its unnormalized CPU declarations.
 */
const lipoRowEvidence = (architecture: LipoArchitecture): string[] => [
  ...architecture.limitations,
  ...lipoCpuSourceLimitations(architecture),
];

/** The most specific name a FAT slice's own CPU identity supports. */
const structuralSliceName = (slice: MachoSlice): string =>
  ((slice.fat_cpu_type ?? slice.cpu_type) === 12
    ? machoKnownArm32Subtype(slice.fat_cpu_subtype ?? slice.cpu_subtype)
    : undefined) ?? slice.architecture;

/**
 * Keep slice paths distinct: two FAT slices can share an identity name, so a
 * repeated name is qualified by the slice's FAT offset, which is unique.
 */
const uniqueSliceName = (
  name: string,
  offset: number,
  used: Set<string>,
): string => {
  const unique = used.has(name) ? `${name}@${String(offset)}` : name;
  used.add(unique);
  return unique;
};

/** Compare lipo's independent ranges with structurally parsed slice identity. */
const readStructuralSlices = async (
  file: FileHandle,
  size: number,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof readMachoImage>>> => {
  const readAt: ReadAt = (offset, length) =>
    readFileHandleRange(file, offset, length, () =>
      assertArtifactReadActive(signal),
    );
  return readMachoImage(readAt, size);
};

const lipoMatchesSlice = (
  reported: LipoArchitecture,
  observed: MachoSlice,
  structurallyUnique: boolean,
): boolean => {
  const observedCpuType = observed.fat_cpu_type ?? observed.cpu_type;
  const observedCpuSubtype = observed.fat_cpu_subtype ?? observed.cpu_subtype;
  const hasPhysicalIdentity =
    reported.file_offset !== null ||
    reported.size !== null ||
    reported.cpu_type_code !== null ||
    reported.cpu_subtype_code !== null;
  return (
    (hasPhysicalIdentity || structurallyUnique) &&
    (reported.numericName !== undefined ||
      lipoNameMatches(reported.name, observed)) &&
    (reported.file_offset === null ||
      reported.file_offset === observed.slice_offset) &&
    (reported.size === null || reported.size === observed.slice_size) &&
    lipoDescribesCpu(reported, observedCpuType, observedCpuSubtype) &&
    (reported.alignment === null ||
      observed.fat_alignment_exponent === null ||
      reported.alignment === 2 ** observed.fat_alignment_exponent)
  );
};

/** Reconcile lipo's specific name with the structural reader's CPU family. */
const lipoNameMatches = (reported: string, observed: MachoSlice): boolean => {
  if (reported === observed.architecture) return true;
  if (observed.cpu_type === 12 && observed.architecture === "arm") {
    const subtype = machoKnownArm32Subtype(
      observed.fat_cpu_subtype ?? observed.cpu_subtype,
    );
    return (reported === "armv5" ? "armv5tej" : reported) === subtype;
  }
  if (reported === machoArchitectureFamily(observed.architecture)) return true;
  // Retain lipo's capability-variant spelling; physical identity is checked separately.
  return (
    machoArchitectureFamily(observed.architecture) === "arm64e" &&
    /^arm64e\.[A-Za-z0-9_]+$/u.test(reported)
  );
};
