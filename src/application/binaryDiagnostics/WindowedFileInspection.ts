import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { absoluteCallerPath } from "../../filesystem/callerPath.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import type { z } from "zod";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisOutputError,
  AnalysisArtifactChangedError,
  AnalysisInputError,
  cancelledBy,
  carriedReason,
} from "../../domain/analysisErrorCore.js";
import {
  createEvidence,
  withEvidenceCallerInputPath,
  type Evidence,
  type EvidenceObservationInput,
  type EvidenceProvider,
} from "../../domain/evidence.js";
import { err, type Result } from "../../domain/result.js";
import {
  ArtifactResourceScope,
  withArtifactFileHandle,
  bindArtifactFileCleanup,
  ArtifactFileCleanupFailure,
  artifactFileCompletion,
  assertArtifactReadActive,
  artifactFileCancellationError,
  artifactSelectedPathErrno,
  ArtifactReaderFailure,
} from "../../resources/index.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import { sameRegularFileState } from "../../filesystem/RegularFile.js";
import { completeProviderEvidence } from "../ProviderOperationExecution.js";
import { parseAnalysisInput } from "../AnalysisInput.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";

/** Generated files such as Linux /proc entries report size 0 but still hold bytes. */
export const ZERO_SIZE_LIMITATION =
  "The file reports a size of 0, so no bytes were read. Generated files such as Linux /proc entries can report 0 while holding content; this result does not show that the file is empty.";

/** Physical read size; it does not shrink with any report's resolution. */
const READ_BYTES = 65_536;

/** The selected byte window of an admitted regular file. */
export interface FileWindow {
  readonly offset: number;
  readonly length: number;
  /** Size of the whole file. */
  readonly size: number;
}

/** One observation over a file read once from start to end. */
export interface WindowedFileScan<Report> {
  /** Observe the next physical read, which never crosses a window boundary. */
  readonly chunk: (bytes: Buffer, position: number, selected: boolean) => void;
  /** Build the report after the whole file was read and its identity rechecked. */
  readonly finish: (sha256: string) => Report;
}

interface WindowedInput {
  readonly path: string;
  readonly offset: number;
  readonly length?: number | undefined;
}

interface WindowedReport {
  readonly artifact: { readonly path: string; readonly sha256: string };
  readonly limitations: readonly string[];
}

/** What one operation adds to the shared windowed whole-file read. */
export interface WindowedFileInspectionSpec<
  Input extends WindowedInput,
  Report extends WindowedReport,
> {
  readonly operation: string;
  readonly provider: EvidenceProvider;
  readonly inputSchema: z.ZodType<Input>;
  readonly reportSchema: z.ZodType<Report>;
  /** Names the work in messages, such as "entropy inspection". */
  readonly activity: string;
  /** Names a retained descriptor in messages, such as "byte-entropy". */
  readonly descriptorLabel: string;
  /** Message for a read failure no typed reason explains. */
  readonly unreadableMessage: string;
  readonly parameters: (input: Input) => EvidenceObservationInput["parameters"];
  /**
   * Start the scan of an admitted window. Refuse here, before any byte is
   * read, when the window cannot produce a report.
   */
  readonly begin: (
    input: Input,
    window: FileWindow,
  ) => WindowedFileScan<Report>;
}

/**
 * Admit one local regular file, read it once in file order while hashing all
 * of it, and hand each physical read to the operation's scan with whether it
 * lies in the selected window. Identity is checked before and after the read;
 * cancellation, cleanup and retained descriptors are handled here once for
 * every windowed byte observation.
 */
export class WindowedFileInspection<
  Input extends WindowedInput,
  Report extends WindowedReport,
> {
  readonly #resources: ArtifactResourceScope;

  constructor(
    private readonly spec: WindowedFileInspectionSpec<Input, Report>,
    private readonly files: Pick<
      typeof import("node:fs/promises"),
      "open" | "stat"
    > = { open, stat },
    resources: ArtifactResourceScope = new ArtifactResourceScope(),
    // The selected path is read on this host unless a caller selects one.
    private readonly platform: NodeJS.Platform = HOST_PLATFORM.platform,
  ) {
    this.#resources = resources;
  }

  async inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    try {
      return await this.#resources.run(() => this.#inspect(rawInput, options));
    } catch (cause: unknown) {
      const failure = new AnalysisOutputError(
        this.spec.operation,
        `A retained ${this.spec.descriptorLabel} file descriptor could not be released before inspection.`,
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

  close(): Promise<void> {
    return this.#resources.close();
  }

  async #inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const { spec } = this;
    const operation = spec.operation;
    const invalid = (field: string, message: string) =>
      new AnalysisInputError(operation, undefined, [
        { path: [field], reason: "invalid_value", message },
      ]);
    const parsed = parseAnalysisInput(
      operation,
      rawInput,
      spec.inputSchema,
      options?.signal,
    );
    if (!parsed.ok) return parsed;
    let input: Input = parsed.value;
    const callerInputPath = input.path;
    input = { ...input, path: absoluteCallerPath(input.path) };
    const evidenceFromReport = (report: Report): Evidence =>
      withEvidenceCallerInputPath(
        createEvidence(
          { path: input.path, format: "file", sha256: report.artifact.sha256 },
          spec.provider,
          {
            operation,
            parameters: spec.parameters(input),
            result: report,
            rawResult: null,
            confidence: "observed",
            limitations: [...report.limitations],
            locations: [{ kind: "artifact-path", path: input.path }],
          },
        ),
        callerInputPath,
      );
    // Cleanup errors erase the callback's generic type. Validate their completed
    // value before publishing it as this operation's observation.
    const completedObservation = (value: unknown): Evidence | undefined => {
      const report = spec.reportSchema.safeParse(value);
      return report.success && report.data.artifact.path === input.path
        ? evidenceFromReport(report.data)
        : undefined;
    };
    let admitted = false;
    // The shared owner classifies the read's typed reasons; once admitted,
    // losing the selected path is a change to the selected file.
    const readFailure = (cause: unknown) =>
      classifyProviderFailure(cause, {
        providerId: spec.provider.id,
        operation,
        recognise: (raw, details) =>
          admitted && artifactSelectedPathErrno(raw) !== undefined
            ? new AnalysisArtifactChangedError(
                operation,
                input.path,
                `Selected file path changed during ${spec.activity}.`,
                { ...details, cause: raw },
              )
            : undefined,
        file: { path: input.path, description: "file" },
        unclassified: (raw, details) =>
          new AnalysisOutputError(
            operation,
            raw instanceof ArtifactReaderFailure
              ? raw.message
              : spec.unreadableMessage,
            { ...details, cause: raw },
          ),
      });
    try {
      const before = await this.files.stat(input.path, { bigint: true });
      assertArtifactReadActive(options?.signal);
      if (!before.isFile()) throw invalid("path", "Expected a regular file.");
      admitted = true;
      // Only an admitted selected file may consult filesystem spelling. Do not
      // replace symlink/junction/8.3 aliases or touch source-derived paths.
      if (this.platform === "win32") {
        const canonical = await realpath(input.path).catch(() => undefined);
        assertArtifactReadActive(options?.signal);
        if (canonical?.toLowerCase() === input.path.toLowerCase())
          input = { ...input, path: canonical };
      }
      const file = await this.files.open(
        input.path,
        constants.O_RDONLY | constants.O_NONBLOCK,
      );
      const report = await withArtifactFileHandle(
        input.path,
        file,
        this.#resources,
        options?.signal,
        async (file) => {
          const initial = await file.stat({ bigint: true });
          const changed = () =>
            new AnalysisArtifactChangedError(
              operation,
              input.path,
              `File identity, size or timestamps changed during ${spec.activity}.`,
            );
          if (!initial.isFile() || !sameRegularFileState(initial, before))
            throw changed();
          const size = Number(initial.size);
          if (!Number.isSafeInteger(size))
            throw invalid(
              "path",
              "File size exceeds exact numeric offset representation.",
            );
          if (input.offset > size)
            throw invalid(
              "offset",
              "Selected byte window starts beyond the end of the file.",
            );
          const length = input.length ?? size - input.offset;
          if (length > size - input.offset)
            throw invalid(
              "length",
              "Selected byte window extends beyond the end of the file.",
            );
          const scan = spec.begin(input, {
            offset: input.offset,
            length,
            size,
          });
          const end = input.offset + length;
          const buffer = Buffer.alloc(READ_BYTES);
          const hash = createHash("sha256");
          let position = 0;
          while (position < size) {
            assertArtifactReadActive(options?.signal);
            const selected = position >= input.offset && position < end;
            const boundary =
              position < input.offset ? input.offset : selected ? end : size;
            const wanted = Math.min(buffer.length, boundary - position);
            let filled = 0;
            while (filled < wanted) {
              assertArtifactReadActive(options?.signal);
              const { bytesRead } = await file.read(
                buffer,
                filled,
                wanted - filled,
                position + filled,
              );
              if (bytesRead === 0) throw changed();
              filled += bytesRead;
            }
            const bytes = buffer.subarray(0, filled);
            hash.update(bytes);
            scan.chunk(bytes, position, selected);
            position += filled;
          }
          if (
            !sameRegularFileState(initial, await file.stat({ bigint: true })) ||
            !sameRegularFileState(
              initial,
              await this.files.stat(input.path, { bigint: true }),
            )
          )
            throw changed();
          assertArtifactReadActive(options?.signal);
          return scan.finish(hash.digest("hex"));
        },
      );
      return completeProviderEvidence(
        evidenceFromReport(report),
        options?.signal,
      );
    } catch (cause) {
      const completion = artifactFileCompletion(cause);
      if (cause instanceof ArtifactFileCleanupFailure) {
        const outcome = cause.fileCleanupFailure.outcome;
        const cleanup = new AnalysisOutputError(
          operation,
          "Could not confirm closing the selected file.",
          {
            cause,
            cleanup: cause.cleanup,
            ...(completion === undefined
              ? {}
              : { partialObservation: completedObservation(completion.value) }),
          },
        );
        bindArtifactFileCleanup(cause, cleanup);
        if (
          outcome.kind === "failed" &&
          outcome.cause instanceof ArtifactReaderFailure &&
          outcome.cause.reason === "cancelled"
        ) {
          const cancelled = artifactFileCancellationError(
            operation,
            outcome.cause,
            { cleanup: cause.cleanup },
          ).retainSecondaryFailure(cleanup);
          bindArtifactFileCleanup(cause, cancelled);
          return err(cancelled);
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
          return err(cancelled);
        }
        if (outcome.kind === "failed") {
          const primary = readFailure(outcome.cause);
          return err(
            analysisErrorWithCleanupDependencies(primary, cleanup, operation),
          );
        }
        return err(cleanup);
      }
      if (cause instanceof ArtifactReaderFailure) {
        if (cause.reason === "cancelled") {
          const cancelled = artifactFileCancellationError(
            operation,
            cause,
            completion === undefined
              ? {}
              : {
                  partialObservation: completedObservation(completion.value),
                },
          );
          bindArtifactFileCleanup(cause, cancelled);
          return err(cancelled);
        }
        const retry = new AnalysisOutputError(
          operation,
          `A previous ${spec.descriptorLabel} file descriptor is still owned; cleanup must succeed before another file can be inspected.`,
          {
            cause,
            ...(cause.cleanup === undefined ? {} : { cleanup: cause.cleanup }),
          },
        );
        bindArtifactFileCleanup(cause, retry);
        return err(retry);
      }
      return err(readFailure(cause));
    }
  }
}
