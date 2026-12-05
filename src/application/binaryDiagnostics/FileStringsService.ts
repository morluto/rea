import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { absoluteCallerPath } from "../../filesystem/callerPath.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { FILE_STRINGS_PROVIDER } from "../../domain/investigationProviders.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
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
} from "../../domain/evidence.js";
import {
  createFileStringScanner,
  fileStringsSchema,
  inspectFileStringsInputSchema,
  MAX_FILE_STRINGS,
  MAX_FILE_STRING_VALUE_CHARACTERS,
  type FileStrings,
} from "../../domain/native/fileStrings.js";
import { parameterBudgetLimit } from "../../domain/parameterBudget.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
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
const ZERO_SIZE_LIMITATION =
  "The file reports a size of 0, so no bytes were read. Generated files such as Linux /proc entries can report 0 while holding content; this result does not show that the file is empty.";

const OPERATION = "inspect_file_strings";
const invalid = (field: string, message: string) =>
  new AnalysisInputError(OPERATION, undefined, [
    { path: [field], reason: "invalid_value", message },
  ]);

/** Printable strings of any local file, shared by CLI and MCP, with one file-wide read. */
export class FileStringsService {
  readonly #resources: ArtifactResourceScope;

  constructor(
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
        OPERATION,
        "A retained file-strings file descriptor could not be released before inspection.",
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
    const parsed = parseAnalysisInput(
      OPERATION,
      rawInput,
      inspectFileStringsInputSchema,
      options?.signal,
    );
    if (!parsed.ok) return parsed;
    let input = parsed.value;
    const callerInputPath = input.path;
    input = { ...input, path: absoluteCallerPath(input.path) };
    const evidenceFromReport = (report: FileStrings): Evidence =>
      withEvidenceCallerInputPath(
        createEvidence(
          { path: input.path, format: "file", sha256: report.artifact.sha256 },
          FILE_STRINGS_PROVIDER,
          {
            operation: OPERATION,
            parameters: {
              path: input.path,
              min_length: input.min_length,
              encodings: input.encodings,
              offset: input.offset,
              ...(input.length === undefined ? {} : { length: input.length }),
            },
            result: report,
            rawResult: null,
            confidence: "observed",
            limitations: report.limitations,
            locations: [{ kind: "artifact-path", path: input.path }],
          },
        ),
        callerInputPath,
      );
    // Cleanup errors erase the callback's generic type. Validate their completed
    // value before publishing it as this operation's observation.
    const completedObservation = (value: unknown): Evidence | undefined => {
      const report = fileStringsSchema.safeParse(value);
      return report.success && report.data.artifact.path === input.path
        ? evidenceFromReport(report.data)
        : undefined;
    };
    let admitted = false;
    // The shared owner classifies the read's typed reasons; once admitted,
    // losing the selected path is a change to the selected file.
    const readFailure = (cause: unknown) =>
      classifyProviderFailure(cause, {
        providerId: FILE_STRINGS_PROVIDER.id,
        operation: OPERATION,
        recognise: (raw, details) =>
          admitted && artifactSelectedPathErrno(raw) !== undefined
            ? new AnalysisArtifactChangedError(
                OPERATION,
                input.path,
                "Selected file path changed during string inspection.",
                { ...details, cause: raw },
              )
            : undefined,
        file: { path: input.path, description: "file" },
        unclassified: (raw, details) =>
          new AnalysisOutputError(
            OPERATION,
            raw instanceof ArtifactReaderFailure
              ? raw.message
              : "Could not read complete file string evidence.",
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
              OPERATION,
              input.path,
              "File identity, size or timestamps changed during string inspection.",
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
          const end = input.offset + length;
          const scanner = createFileStringScanner({
            minLength: input.min_length,
            encodings: input.encodings,
            window: { offset: input.offset, length },
            fileBytes: size,
          });
          const buffer = Buffer.alloc(65_536);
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
            // After the cap is reached the rest is hashed but not decoded.
            if (selected && !scanner.overflowed) scanner.push(bytes, position);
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
          const scanned = scanner.finish();
          if ("overflow" in scanned) {
            const fitting = scanned.overflow.completeBefore - input.offset;
            throw parseLimitConstraint(
              OPERATION,
              "capacity",
              decodeLimit(
                "file-strings",
                `The selected window holds more than ${String(MAX_FILE_STRINGS)} strings. A window of ${String(fitting)} bytes from offset ${String(input.offset)} fits; page the file with later offsets, or raise min_length.`,
                { name: "strings per window", maximum: MAX_FILE_STRINGS },
              ),
              {
                retryable: false,
                reportedLimitContext: {
                  window_offset: input.offset,
                  window_length: length,
                  fitting_length: fitting,
                },
                limit: parameterBudgetLimit(
                  "length",
                  {
                    minimum: 0,
                    maximum: fitting,
                    default_value: size - input.offset,
                    unit: "bytes",
                  },
                  length,
                ),
              },
            );
          }
          return {
            artifact: {
              path: input.path,
              bytes: size,
              sha256: hash.digest("hex"),
            },
            window: { offset: input.offset, length },
            min_length: input.min_length,
            encodings: input.encodings,
            strings: scanned.strings,
            limitations: [
              "Strings are runs of printable characters, not parsed structure; a run can join unrelated fields or be coincidental bytes.",
              "UTF-16 strings are reported only when every code unit is a printable Latin-1 character. With both UTF-16 byte orders selected, the same bytes can appear once in each order, shifted by one byte.",
              `A value holds at most ${String(MAX_FILE_STRING_VALUE_CHARACTERS)} characters; length and byte_length describe the whole string.`,
              "The file-wide hash covers the entire file; strings cover only the selected window.",
              ...(size === 0 ? [ZERO_SIZE_LIMITATION] : []),
            ],
          };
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
          OPERATION,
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
            OPERATION,
            outcome.cause,
            { cleanup: cause.cleanup },
          ).retainSecondaryFailure(cleanup);
          bindArtifactFileCleanup(cause, cancelled);
          return err(cancelled);
        }
        const cancellation = completion?.cancellation;
        if (cancellation !== undefined) {
          const cancelled = cancelledBy(
            OPERATION,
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
            analysisErrorWithCleanupDependencies(primary, cleanup, OPERATION),
          );
        }
        return err(cleanup);
      }
      if (cause instanceof ArtifactReaderFailure) {
        if (cause.reason === "cancelled") {
          const cancelled = artifactFileCancellationError(
            OPERATION,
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
          OPERATION,
          "A previous file-strings file descriptor is still owned; cleanup must succeed before another file can be inspected.",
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
