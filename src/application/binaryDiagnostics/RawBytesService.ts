import { constants as bufferConstants } from "node:buffer";
import { RawBytesBudget } from "./RawBytesBudget.js";
import { requireAuthenticationHeadroom } from "../JsonAuthenticationHeadroom.js";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import type { z } from "zod";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { RAW_BYTES_PROVIDER } from "../../domain/investigationProviders.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisOutputError,
  AnalysisResourceConstraintError,
  AnalysisAccessDeniedError,
  AnalysisArtifactChangedError,
  cancelledBy,
  carriedReason,
  AnalysisInputError,
} from "../../domain/analysisErrorCore.js";
import {
  createEvidence,
  evidenceEnvelopeForAdmission,
  type Evidence,
} from "../../domain/evidence.js";
import {
  formatHexDump,
  hexDumpCodeUnits,
  RAW_BYTES_WORK_BUDGET,
  inspectRawBytesInputSchema,
  inspectRawBytesSchema,
  searchRawBytesInputSchema,
  searchRawBytesSchema,
  type InspectRawBytes,
  type SearchRawBytes,
} from "../../domain/native/rawBytes.js";
import { err, type Result } from "../../domain/result.js";
import {
  ArtifactResourceScope,
  withArtifactFileHandle,
  bindArtifactFileCleanup,
  ArtifactFileCleanupFailure,
  artifactFileCompletion,
  assertArtifactReadActive,
  artifactFileCancellationCause,
  artifactSelectedPathErrno,
  ArtifactReaderFailure,
} from "../../resources/index.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import { sameRegularFileState } from "../../filesystem/RegularFile.js";
import {
  completeProviderEvidence,
  retainProjectedArtifactObservation,
} from "../ProviderOperationExecution.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { parseAnalysisInput } from "../AnalysisInput.js";
import {
  matchContext,
  scanForPattern,
  type AdmittedFile,
} from "./RawBytesScan.js";

const INSPECT = "inspect_raw_bytes";
const SEARCH = "search_raw_bytes";

const OFFSET_LIMITATION =
  "Offsets are absolute positions in the file on disk, not program memory addresses; a loader-adjusted address from an analyzed program generally differs.";
const ZERO_SIZE_LIMITATION =
  "The file reports a size of 0, so no bytes were read. Generated files such as Linux /proc entries can report 0 while holding content; this result does not show that the file is empty.";

const invalidInput = (operation: string, field: string, message: string) =>
  new AnalysisInputError(operation, undefined, [
    { path: [field], reason: "invalid_value", message },
  ]);

/** One operation's read: its report plus the Evidence parameters that selected it. */
interface RawBytesObservation<
  Report extends {
    readonly artifact: { readonly path: string };
    readonly limitations: readonly string[];
  },
> {
  readonly operation: string;
  readonly path: string;
  readonly maxWorkBytes: number;
  readonly parameters: Record<string, unknown>;
  readonly schema: z.ZodType<Report>;
  readonly read: (
    admitted: AdmittedFile,
    retainPartial: (observe: () => Report | undefined) => void,
  ) => Promise<Report>;
}

/** Offline raw file-offset observations shared by CLI and MCP. */
export class RawBytesService {
  readonly #resources: ArtifactResourceScope;

  constructor(
    private readonly files: Pick<
      typeof import("node:fs/promises"),
      "open" | "stat"
    > = { open, stat },
    resources: ArtifactResourceScope = new ArtifactResourceScope(),
  ) {
    this.#resources = resources;
  }

  /** Return one bounded slice of the file at an absolute offset, with an xxd dump. */
  inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return this.#guarded(INSPECT, async () => {
      const parsed = parseAnalysisInput(
        INSPECT,
        rawInput,
        inspectRawBytesInputSchema,
        options?.signal,
      );
      if (!parsed.ok) return parsed;
      const input = parsed.value;
      return this.#observe(
        {
          operation: INSPECT,
          path: input.path,
          maxWorkBytes:
            input.max_work_bytes ?? RAW_BYTES_WORK_BUDGET.default_value,
          parameters: {
            path: input.path,
            ...(input.max_work_bytes === undefined
              ? {}
              : { max_work_bytes: input.max_work_bytes }),
            offset: input.offset,
            length: input.length,
          },
          schema: inspectRawBytesSchema,
          read: async (admitted): Promise<InspectRawBytes> => {
            const { size, invalid } = admitted;
            if (input.offset > size)
              throw invalid(
                "offset",
                "Selected byte window starts beyond the end of the file.",
              );
            if (input.length > size - input.offset)
              throw invalid(
                "length",
                "Selected byte window extends beyond the end of the file.",
              );
            const dumpUnits = hexDumpCodeUnits(input.length, input.offset);
            admitted.work.requirePeak(
              BigInt(input.length) * 5n + dumpUnits * 4n,
            );
            admitted.work.buffer(input.length);
            admitted.work.text(BigInt(input.length) * 2n);
            admitted.work.text(dumpUnits);
            admitted.work.text(dumpUnits);
            const bytes = Buffer.alloc(input.length);
            await admitted.readExactly(bytes, 0, input.length, input.offset);
            return {
              artifact: { path: input.path, bytes: size },
              window: { offset: input.offset, length: input.length },
              data_hex: bytes.toString("hex"),
              hex_dump: formatHexDump(bytes, input.offset),
              limitations: [OFFSET_LIMITATION],
            };
          },
        },
        options,
      );
    });
  }

  /** Scan the file in bounded chunks for a masked byte pattern and report file offsets. */
  search(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    return this.#guarded(SEARCH, async () => {
      const parsed = parseAnalysisInput(
        SEARCH,
        rawInput,
        searchRawBytesInputSchema,
        options?.signal,
      );
      if (!parsed.ok) return parsed;
      const input = parsed.value;
      return this.#observe(
        {
          operation: SEARCH,
          path: input.path,
          maxWorkBytes:
            input.max_work_bytes ?? RAW_BYTES_WORK_BUDGET.default_value,
          parameters: {
            path: input.path,
            ...(input.max_work_bytes === undefined
              ? {}
              : { max_work_bytes: input.max_work_bytes }),
            pattern: input.pattern,
            ...(input.mask === undefined ? {} : { mask: input.mask }),
            start_offset: input.start_offset,
            max_matches: input.max_matches,
            context_lines: input.context_lines,
          },
          schema: searchRawBytesSchema,
          read: async (admitted, retainPartial): Promise<SearchRawBytes> => {
            if (input.start_offset > admitted.size)
              throw admitted.invalid(
                "start_offset",
                "Search start lies beyond the end of the file.",
              );
            admitted.work.reserve(
              BigInt(input.pattern.length + (input.mask?.length ?? 0)) * 2n,
            );
            const matches: SearchRawBytes["matches"] = [];
            let patternBytes = 0;
            let nextOffset: number | null = input.start_offset;
            let complete = false;
            const report = (): SearchRawBytes => ({
              artifact: { path: input.path, bytes: admitted.size },
              pattern_bytes: patternBytes,
              start_offset: input.start_offset,
              matches,
              complete,
              next_offset: nextOffset,
              limitations: [
                OFFSET_LIMITATION,
                "Overlapping matches are all reported; a match is reported at the offset of its first byte.",
                "max_work_bytes bounds materialized buffers and rendered text; lower max_matches or context_lines for smaller replies.",
                ...(nextOffset === null
                  ? []
                  : [
                      "The scan stopped before all matching positions were examined; repeat with start_offset set to next_offset to continue.",
                    ]),
                ...(matches.some((match) => match.context === null)
                  ? [
                      "Some observed matches have no retained context because reading stopped; null context does not mean the match is absent.",
                    ]
                  : []),
                ...(admitted.size === 0 ? [ZERO_SIZE_LIMITATION] : []),
              ],
            });
            // Offset observations outlive later scan/context reads and final cleanup.
            retainPartial(() => (matches.length === 0 ? undefined : report()));
            const found = await scanForPattern(
              admitted,
              input,
              (offset, length) => {
                patternBytes = length;
                nextOffset = offset + 1;
                matches.push({ offset, context: null });
              },
            );
            patternBytes = found.patternBytes;
            nextOffset = found.nextOffset;
            complete = found.nextOffset === null;
            for (let index = 0; index < matches.length; index++) {
              const offset = matches[index]!.offset;
              matches[index] = {
                offset,
                context: await matchContext(
                  admitted,
                  offset,
                  patternBytes,
                  input.context_lines,
                ),
              };
            }
            return report();
          },
        },
        options,
      );
    });
  }

  close(): Promise<void> {
    return this.#resources.close();
  }

  async #guarded(
    operation: string,
    run: () => Promise<Result<Evidence, AnalysisError>>,
  ): Promise<Result<Evidence, AnalysisError>> {
    try {
      return await this.#resources.run(run);
    } catch (cause: unknown) {
      const failure = new AnalysisOutputError(
        operation,
        "A retained raw-bytes file descriptor could not be released before inspection.",
        {
          cause,
          ...(cause instanceof ArtifactReaderFailure &&
          cause.cleanup !== undefined
            ? { cleanup: cause.cleanup }
            : {}),
        },
      );
      bindArtifactFileCleanup(cause, failure);
      return err(failure);
    }
  }

  async #observe<
    Report extends {
      readonly artifact: { readonly path: string };
      readonly limitations: readonly string[];
    },
  >(
    observation: RawBytesObservation<Report>,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const { operation, path } = observation;
    const invalid = (field: string, message: string) =>
      invalidInput(operation, field, message);
    const evidenceFromReport = (report: Report): Evidence => {
      const target = { kind: "unknown", reason: "not-observed" } as const;
      const record = {
        operation,
        parameters: observation.parameters,
        result: report,
        rawResult: null,
        confidence: "observed" as const,
        limitations: report.limitations,
        locations: [{ kind: "artifact-path" as const, path }],
      };
      const admission = requireAuthenticationHeadroom(
        evidenceEnvelopeForAdmission(target, RAW_BYTES_PROVIDER, record),
        {
          operation,
          path,
          description: "Raw byte Evidence cannot be materialized",
          serializedCodeUnitLimit: bufferConstants.MAX_STRING_LENGTH,
        },
      );
      if (!admission.ok) throw admission.error;
      return createEvidence(target, RAW_BYTES_PROVIDER, record);
    };
    const work = new RawBytesBudget(observation.maxWorkBytes, operation);
    // Cleanup errors erase the callback's generic type. Validate their completed
    // value before publishing it as this operation's observation.
    const completedObservation = (value: unknown): Evidence | undefined => {
      const report = observation.schema.safeParse(value);
      if (!report.success || report.data.artifact.path !== path)
        return undefined;
      try {
        return evidenceFromReport(report.data);
      } catch (cause) {
        if (cause instanceof AnalysisResourceConstraintError) return undefined;
        throw cause;
      }
    };
    let observePartial: (() => Report | undefined) | undefined;
    const partialObservation = (): Evidence | undefined => {
      const report = observePartial?.();
      return report === undefined ? undefined : completedObservation(report);
    };
    const failed = (
      failure: AnalysisError,
    ): Result<Evidence, AnalysisError> => {
      const observation = partialObservation();
      if (observation !== undefined)
        retainProjectedArtifactObservation(failure, undefined, observation);
      return err(failure);
    };
    let admitted = false;
    const readFailure = (rawCause: unknown) =>
      classifyProviderFailure(rawCause, {
        providerId: RAW_BYTES_PROVIDER.id,
        operation,
        recognise: (cause, details) => {
          if (cause instanceof Error && "code" in cause) {
            if (cause.code === "EACCES" || cause.code === "EPERM")
              return new AnalysisAccessDeniedError(
                operation,
                path,
                cause.code,
                {
                  ...details,
                  cause,
                },
              );
            const pathErrno = artifactSelectedPathErrno(cause);
            if (pathErrno !== undefined)
              return admitted
                ? new AnalysisArtifactChangedError(
                    operation,
                    path,
                    "Selected file path changed during raw byte inspection.",
                    { ...details, cause },
                  )
                : new AnalysisInputError(operation, { ...details, cause }, [
                    {
                      path: ["path"],
                      reason: "invalid_value",
                      message:
                        pathErrno === "ENOENT" || pathErrno === "ENOTDIR"
                          ? "Selected file could not be found."
                          : pathErrno === "ELOOP"
                            ? `Selected file path could not be resolved because symbolic-link traversal looped or exceeded the host limit (ELOOP): ${path}`
                            : `Selected file path exceeds the host path or component length limit (ENAMETOOLONG): ${path}`,
                    },
                  ]);
          }
          return undefined;
        },
        unclassified: (cause, details) =>
          new AnalysisOutputError(
            operation,
            cause instanceof ArtifactReaderFailure
              ? cause.message
              : "Could not read complete raw byte evidence.",
            { ...details, cause },
          ),
      });
    try {
      const before = await this.files.stat(path, { bigint: true });
      if (!before.isFile()) throw invalid("path", "Expected a regular file.");
      admitted = true;
      const handle = await this.files.open(
        path,
        constants.O_RDONLY | constants.O_NONBLOCK,
      );
      const report = await withArtifactFileHandle(
        path,
        handle,
        this.#resources,
        options?.signal,
        async (file) => {
          const initial = await file.stat({ bigint: true });
          const changed = () =>
            new AnalysisArtifactChangedError(
              operation,
              path,
              "File identity, size or timestamps changed during raw byte inspection.",
            );
          if (!initial.isFile() || !sameRegularFileState(initial, before))
            throw changed();
          const size = Number(initial.size);
          if (!Number.isSafeInteger(size))
            throw invalid(
              "path",
              "File size exceeds exact numeric offset representation.",
            );
          const result = await observation.read(
            {
              file,
              work,
              size,
              signal: options?.signal,
              invalid,
              readExactly: async (buffer, bufferOffset, length, position) => {
                let filled = 0;
                while (filled < length) {
                  assertArtifactReadActive(options?.signal);
                  const { bytesRead } = await file.read(
                    buffer,
                    bufferOffset + filled,
                    length - filled,
                    position + filled,
                  );
                  if (bytesRead === 0) throw changed();
                  filled += bytesRead;
                }
              },
            },
            (observe) => {
              observePartial = observe;
            },
          );
          observePartial = () => result;
          if (
            !sameRegularFileState(initial, await file.stat({ bigint: true })) ||
            !sameRegularFileState(
              initial,
              await this.files.stat(path, { bigint: true }),
            )
          )
            throw changed();
          assertArtifactReadActive(options?.signal);
          return result;
        },
      );
      return completeProviderEvidence(
        evidenceFromReport(report),
        options?.signal,
      );
    } catch (cause) {
      const completion = artifactFileCompletion(cause);
      const partial =
        completion === undefined
          ? partialObservation()
          : (completedObservation(completion.value) ?? partialObservation());
      if (cause instanceof ArtifactFileCleanupFailure) {
        const outcome = cause.fileCleanupFailure.outcome;
        const cleanup = new AnalysisOutputError(
          operation,
          "Could not confirm closing the selected file.",
          {
            cause,
            cleanup: cause.cleanup,
            ...(partial === undefined ? {} : { partialObservation: partial }),
          },
        );
        bindArtifactFileCleanup(cause, cleanup);
        if (
          outcome.kind === "failed" &&
          outcome.cause instanceof ArtifactReaderFailure &&
          outcome.cause.reason === "cancelled"
        ) {
          const cancelled = cancelledBy(
            operation,
            carriedReason(artifactFileCancellationCause(outcome.cause)),
            {
              cleanup: cause.cleanup,
            },
          ).retainSecondaryFailure(cleanup);
          bindArtifactFileCleanup(cause, cancelled);
          return failed(cancelled);
        }
        const cancellation = completion?.cancellation;
        if (cancellation !== undefined) {
          const cancelled = cancelledBy(
            operation,
            carriedReason(cancellation.reason),
            {
              partialObservation: cleanup.partialObservation,
              cleanup: cause.cleanup,
            },
          ).retainSecondaryFailure(cleanup);
          bindArtifactFileCleanup(cause, cancelled);
          return failed(cancelled);
        }
        if (outcome.kind === "failed") {
          const primary = readFailure(outcome.cause);
          return failed(
            analysisErrorWithCleanupDependencies(primary, cleanup, operation),
          );
        }
        return failed(cleanup);
      }
      if (cause instanceof ArtifactReaderFailure) {
        if (cause.reason === "cancelled") {
          const cancelled = cancelledBy(
            operation,
            carriedReason(artifactFileCancellationCause(cause)),
            completion === undefined
              ? {}
              : {
                  partialObservation: completedObservation(completion.value),
                },
          );
          bindArtifactFileCleanup(cause, cancelled);
          return failed(cancelled);
        }
        const retry = new AnalysisOutputError(
          operation,
          "A previous raw-bytes file descriptor is still owned; cleanup must succeed before another file can be inspected.",
          {
            cause,
            ...(cause.cleanup === undefined ? {} : { cleanup: cause.cleanup }),
          },
        );
        bindArtifactFileCleanup(cause, retry);
        return failed(retry);
      }
      return failed(readFailure(cause));
    }
  }
}
