import {
  artifactReaderTargetFailure,
  assertArtifactReadActive,
  readerIntegrityFailure,
  ArtifactResourceScope,
  ArtifactReaderFailure,
  withArtifactRegularFile,
  bindArtifactFileCleanup,
  withArtifactCleanupFailure,
  artifactFilePrimaryFacts,
  artifactFileCancellationError,
  artifactFileCompletion,
  projectSelectedArtifactFileFailure,
} from "../resources/index.js";
import { MODEL_ARTIFACT_PROVIDER_IDENTITY } from "./ModelArtifactProviderIdentity.js";
import { lstat, type FileHandle } from "node:fs/promises";
import type { ModelArtifactPort } from "../ports/model/ModelArtifactPort.js";
import { createModelArtifactEvidence } from "../domain/model/modelArtifactEvidence.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type {
  ModelArtifact,
  ModelArtifactPartial,
  ModelArtifactInput,
} from "../domain/model/modelArtifact.js";
import {
  modelArtifactPartialSchema,
  modelArtifactSchema,
} from "../domain/model/modelArtifact.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisAccessDeniedError,
  AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  couldBeGitLfsPointer,
  parseGitLfsPointer,
} from "../domain/gitLfsPointer.js";
import { ParseFailureError, unsupportedInput } from "../domain/parseFailure.js";
import { ModelHeaderReader } from "./ModelHeaderReader.js";
import {
  readPickleFile,
  readPytorchZip,
  type PickleArtifact,
} from "./PytorchArtifactReader.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import { modelArtifactBudgets } from "../domain/model/modelArtifactQuery.js";
import { parseFailureAnalysisError } from "../domain/parseFailureAnalysisError.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { GgufPaddingCheck } from "./GgufPadding.js";
import { GgufHeader } from "./GgufHeader.js";
import {
  readSafetensorsHeader,
  readSafetensorsIndex,
} from "./SafetensorsHeader.js";
import { readOnnxModel } from "./OnnxHeader.js";
import {
  classifyModelPrefix,
  MODEL_FORMAT,
  modelCapacityFailure,
  modelBudgetConstraint,
  modelCapacityConstraint,
  ModelReportBudget,
} from "./ModelFormat.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  isSelectedRegularFileError,
  sameRegularFileState,
} from "../filesystem/RegularFile.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { hostDescriptorPressure } from "../process/hostDescriptorPressure.js";

const OPERATION = "inspect_model_artifact";

interface ModelInspection {
  readonly input: ModelArtifactInput;
  readonly budgets: ReturnType<typeof modelArtifactBudgets>;
  readonly reportBudget: ModelReportBudget;
  readonly signal: AbortSignal | undefined;
}

export class ModelArtifactProvider implements ModelArtifactPort {
  readonly identity = MODEL_ARTIFACT_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();
  #busy = false;

  async close(): Promise<void> {
    try {
      await this.#resources.close();
    } catch (cause) {
      const error = new ProviderCleanupError(
        this.identity.id,
        this.#resources.cleanupResources,
        {},
        { cause, operation: OPERATION },
      );
      bindArtifactFileCleanup(cause, error);
      throw error;
    }
  }

  async inspect(
    input: ModelArtifactInput,
    options?: ExecutionOptions,
  ): Promise<Result<ModelArtifact, AnalysisError>> {
    if (this.#busy)
      return err(
        new AnalysisResourceConstraintError(
          OPERATION,
          "capacity",
          "One model inspection is already active",
          { concurrent_inspections: 1 },
          { retryable: true, measuredExhaustion: true },
        ),
      );
    this.#busy = true;
    const budgets = modelArtifactBudgets(input);
    const reportBudget = new ModelReportBudget(budgets.max_report_bytes);
    let partialProgress: ModelArtifactPartial | undefined;
    try {
      return ok(
        await this.#resources.run(
          () =>
            withArtifactRegularFile(
              input.path,
              this.#resources,
              options?.signal,
              (source) =>
                this.#read(
                  source,
                  { input, budgets, reportBudget, signal: options?.signal },
                  (progress) => {
                    partialProgress = progress;
                  },
                ),
            ),
          options?.signal,
        ),
      );
    } catch (cause) {
      const providerId = this.identity.id;
      const { cause: primary, origin } = artifactFilePrimaryFacts(cause);
      const capacityError =
        modelCapacityConstraint(OPERATION, primary) ??
        modelBudgetConstraint(OPERATION, primary);
      const formatError = parseFailureAnalysisError(
        OPERATION,
        input.path,
        primary,
      );
      const zipTargetError =
        origin === "owned-or-classified"
          ? artifactReaderTargetFailure(OPERATION, input.path, primary)
          : undefined;
      const selectedFile = isSelectedRegularFileError(primary)
        ? projectSelectedArtifactFileFailure(
            primary,
            OPERATION,
            input.path,
            "model artifact",
          )
        : undefined;
      let error: AnalysisError;
      if (origin === "owned-or-classified" && primary instanceof AnalysisError)
        error = primary;
      else if (capacityError !== undefined) error = capacityError;
      else if (formatError !== undefined) error = formatError;
      else if (zipTargetError !== undefined) error = zipTargetError;
      else if (
        origin === "owned-or-classified" &&
        primary instanceof ArtifactReaderFailure &&
        primary.reason === "cancelled"
      )
        error = artifactFileCancellationError(OPERATION, primary);
      else if (
        origin === "owned-or-classified" &&
        primary instanceof ArtifactReaderFailure &&
        primary.reason === "integrity"
      )
        error = readerIntegrityFailure(OPERATION, input.path, primary, {
          cause,
        });
      else if (
        primary instanceof Error &&
        "code" in primary &&
        (primary.code === "EACCES" || primary.code === "EPERM")
      )
        error = new AnalysisAccessDeniedError(
          OPERATION,
          input.path,
          primary.code,
          { cause: primary },
        );
      else if (selectedFile !== undefined) error = selectedFile;
      else
        error =
          hostDescriptorPressure(OPERATION, primary, { path: input.path }) ??
          new ProviderAdapterError(providerId, OPERATION, {
            cause,
            diagnostics: {
              path: input.path,
              reason: errorMessage(primary),
            },
          });
      if (
        cause instanceof ArtifactReaderFailure &&
        cause.cleanup !== undefined
      ) {
        error = withArtifactCleanupFailure(cause, error, providerId, OPERATION);
      } else {
        bindArtifactFileCleanup(cause, error);
      }
      const completed = artifactFileCompletion(cause);
      if (completed !== undefined) {
        const report = modelArtifactSchema.safeParse(completed.value);
        if (report.success)
          error.retainPartialObservation(
            createModelArtifactEvidence(report.data, this.identity, input),
          );
      }
      if (
        error.partialObservation === undefined &&
        partialProgress !== undefined &&
        (partialProgress.coverage.header === "complete" ||
          partialProgress.declared_metadata_count !== null ||
          partialProgress.declared_tensor_count !== null ||
          partialProgress.metadata.length > 0 ||
          partialProgress.tensor_declarations.length > 0 ||
          partialProgress.tensors.length > 0) &&
        (partialProgress.format !== "safetensors" ||
          reportBudget.fits(partialProgress as JsonValue))
      ) {
        const parsed = modelArtifactPartialSchema.safeParse(partialProgress);
        if (parsed.success)
          error.retainPartialObservation(
            createModelArtifactEvidence(parsed.data, this.identity, input),
          );
      }
      return err(error);
    } finally {
      this.#busy = false;
    }
  }

  async #read(
    source: StableRegularFileDescriptor,
    inspection: ModelInspection,
    retainProgress: (progress: ModelArtifactPartial) => void,
  ): Promise<ModelArtifact> {
    const { input, reportBudget, signal } = inspection;
    const file = source.handle;
    const initial = await file.stat({ bigint: true });
    if (initial.size > BigInt(Number.MAX_SAFE_INTEGER))
      throw modelCapacityFailure(
        "exact-offset",
        "Model file exceeds exact host offset precision",
      );
    const size = Number(initial.size);
    const peek = await readFileHandleRange(file, 0, Math.min(9, size));
    const container = classifyModelPrefix(peek, size);
    if (container === "safetensors" && couldBeGitLfsPointer(peek, size)) {
      const bytes = await readFileHandleRange(file, 0, size, () =>
        assertArtifactReadActive(signal),
      );
      const pointer = parseGitLfsPointer(bytes, size);
      if (pointer !== undefined)
        throw unsupportedInput(
          MODEL_FORMAT,
          `Git LFS pointer for ${pointer.oid} (${pointer.sizeBytes} bytes). Materialize the model file and retry.`,
        );
    }
    const {
      header_length,
      tensors_complete,
      unindexed_bytes,
      ...parsedWithHashes
    } =
      container === "pickle" || container === "zip"
        ? {
            ...(await this.#readPickle(
              source,
              container,
              inspection,
              size,
              retainProgress,
            )),
            unindexed_bytes: 0,
          }
        : await this.#readHeaderOrOnnx(
            file,
            container,
            inspection,
            size,
            retainProgress,
          );
    const { header_sha256, sha256, bytes_read, ...parsed } = parsedWithHashes;
    const hashes = { header_sha256, sha256, bytes_read };
    const after = await file.stat({ bigint: true });
    const named = await lstat(input.path, { bigint: true }).catch(
      (cause: unknown) => {
        if (
          cause instanceof Error &&
          "code" in cause &&
          ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(cause.code))
        )
          throw new ArtifactReaderFailure(
            "integrity",
            "Selected model path changed during inspection",
            { cause, integrityCheck: "container-identity" },
          );
        throw cause;
      },
    );
    if ([after, named].some((stat) => !sameRegularFileState(initial, stat)))
      throw new ArtifactReaderFailure(
        "integrity",
        "Model file changed during inspection",
        { integrityCheck: "container-identity" },
      );
    const groups = new Map<
      string,
      {
        type: string;
        tensors: number;
        parameter_count: bigint;
        bytes: bigint | null;
      }
    >();
    let parameters = 0n;
    let bytes: bigint | null = 0n;
    for (const row of parsed.tensors) {
      const count = BigInt(row.parameter_count);
      parameters += count;
      bytes =
        bytes === null || row.byte_length === null
          ? null
          : bytes + BigInt(row.byte_length);
      const group = groups.get(row.type) ?? {
        type: row.type,
        tensors: 0,
        parameter_count: 0n,
        bytes: 0n,
      };
      group.tensors++;
      group.parameter_count += count;
      group.bytes =
        group.bytes === null || row.byte_length === null
          ? null
          : group.bytes + BigInt(row.byte_length);
      groups.set(row.type, group);
    }
    const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
    if (bytes !== null && bytes > maxSafe)
      throw modelCapacityFailure(
        "exact-offset",
        "Model tensor totals exceed exact host offset precision",
      );
    for (const group of groups.values())
      if (group.bytes !== null && group.bytes > maxSafe)
        throw modelCapacityFailure(
          "exact-offset",
          "Model tensor totals exceed exact host offset precision",
        );
    const index = parsed.format === "safetensors-index";
    const report = {
      artifact: {
        path: input.path,
        file_size: Number(initial.size),
        header_length,
        ...hashes,
        read_scope:
          input.hash === "full" ? ("full-file" as const) : ("header" as const),
      },
      ...parsed,
      totals: {
        confidence: "derived" as const,
        parameter_count: index ? null : parameters.toString(),
        tensor_bytes: index || bytes === null ? null : Number(bytes),
        by_type: [...groups.values()].map((group) => ({
          ...group,
          bytes: group.bytes === null ? null : Number(group.bytes),
          parameter_count: group.parameter_count.toString(),
        })),
      },
      coverage: {
        header: "complete" as const,
        tensor_data: "not-interpreted" as const,
        array_values: parsed.metadata.every((row) => row.preview_complete)
          ? ("complete" as const)
          : ("partial" as const),
        storage_sizes:
          !index &&
          tensors_complete &&
          parsed.tensors.every((row) => row.storage_validation === "consistent")
            ? ("complete" as const)
            : ("partial" as const),
        tensor_ranges:
          !index &&
          tensors_complete &&
          unindexed_bytes === 0 &&
          parsed.tensors.every((row) => row.byte_length !== null)
            ? ("complete" as const)
            : ("partial" as const),
      },
      limitations: index
        ? parsed.limitations
        : [
            "Facts are file declarations; model behavior, weight values and compatibility with an inference runtime were not verified.",
            parsed.format === "pytorch-zip"
              ? "Header SHA-256 commits only to the uncompressed data.pkl record; file size is a separate observation. Different weights may share these declarations."
              : parsed.format === "onnx"
                ? "Header SHA-256 commits only to ONNX declaration bytes in file order, excluding skipped initializer weight payloads; file size is a separate observation. Different weights may share these declarations."
                : "Header SHA-256 commits only to the recorded prefix; file size is a separate observation. Different weights may share these declarations.",
            ...(input.hash === "header"
              ? [
                  "Full-file SHA-256 is unknown because tensor data was not read.",
                ]
              : [
                  "Full-file SHA-256 required streaming the entire file, including tensor data, without interpreting it.",
                ]),
            ...(parsed.metadata.some((row) => !row.preview_complete)
              ? [
                  "Metadata arrays retain at most eight elements per array; remaining values are omitted, with exact declared counts and source byte ranges.",
                ]
              : []),
            ...parsed.limitations,
          ],
    };
    if (!reportBudget.fits(report))
      throw reportBudget.exceeded("The model report is larger than");
    return modelArtifactSchema.parse(report);
  }

  async #readPickle(
    source: StableRegularFileDescriptor,
    container: "pickle" | "zip",
    { input, budgets, reportBudget, signal }: ModelInspection,
    size: number,
    retainProgress: (progress: ModelArtifactPartial) => void,
  ) {
    const retain = (facts: PickleArtifact) => {
      retainProgress({
        kind: "model-artifact-partial",
        artifact: {
          path: input.path,
          observed_file_size: size,
          header_sha256: null,
          sha256: null,
          file_identity: "unverified",
        },
        format: facts.format,
        version: facts.version,
        byte_order: facts.byte_order,
        alignment: facts.alignment,
        declared_metadata_count: null,
        declared_tensor_count: null,
        metadata: [],
        tensor_declarations: [],
        tensors: facts.tensors,
        coverage: {
          header: "complete",
          metadata: "complete",
          tensors: facts.tensors_complete ? "complete" : "partial",
        },
        pickle: facts.pickle,
        ...(facts.pytorch === undefined ? {} : { pytorch: facts.pytorch }),
        limitations: [
          "Full-file hashing did not complete; the full-file SHA-256 and final file identity are unknown.",
          "No model behavior or tensor payload values were interpreted.",
          ...facts.limitations,
        ],
      });
    };
    const full = input.hash === "full";
    return container === "pickle"
      ? readPickleFile(
          source.handle,
          size,
          full,
          budgets,
          reportBudget,
          signal,
          retain,
        )
      : readPytorchZip(
          input.path,
          source,
          size,
          full,
          budgets,
          reportBudget,
          signal,
          retain,
        );
  }

  async #readHeaderOrOnnx(
    file: FileHandle,
    container: "gguf" | "safetensors" | "safetensors-index",
    inspection: ModelInspection,
    size: number,
    retainProgress: (progress: ModelArtifactPartial) => void,
  ) {
    try {
      return {
        ...(await this.#readHeader(
          file,
          container,
          inspection,
          size,
          retainProgress,
        )),
        tensors_complete: true,
      };
    } catch (cause) {
      if (
        container === "safetensors" &&
        cause instanceof ParseFailureError &&
        (cause.kind === "unrecognized" ||
          cause.kind === "malformed" ||
          cause.kind === "truncated")
      ) {
        try {
          const parsed = await readOnnxModel(
            file,
            size,
            inspection.input.hash === "full",
            inspection.reportBudget,
            inspection.signal,
            (declarations) => {
              retainProgress({
                kind: "model-artifact-partial",
                artifact: {
                  path: inspection.input.path,
                  observed_file_size: size,
                  header_sha256: null,
                  sha256: null,
                  file_identity: "unverified",
                },
                format: "onnx",
                version: declarations.version,
                byte_order: null,
                alignment: null,
                declared_metadata_count: declarations.metadata.length,
                declared_tensor_count: declarations.tensors.length,
                metadata: declarations.metadata,
                tensor_declarations: [],
                tensors: declarations.tensors,
                onnx: declarations.onnx,
                coverage: {
                  header: "complete",
                  metadata: "complete",
                  tensors: declarations.tensors_complete
                    ? "complete"
                    : "partial",
                },
                limitations: [
                  "Full-file hashing did not complete; the full-file SHA-256 and final file identity are unknown.",
                  "No model behavior or tensor payload values were interpreted.",
                  ...declarations.limitations,
                ],
              });
            },
          );
          const { tensors_complete, ...rest } = parsed;
          return {
            ...rest,
            tensors_complete,
            unindexed_bytes: 0,
          };
        } catch (onnxCause) {
          if (
            cause.kind !== "unrecognized" ||
            (onnxCause instanceof ParseFailureError &&
              onnxCause.kind === "unrecognized")
          ) {
            throw cause;
          }
          throw onnxCause;
        }
      }
      throw cause;
    }
  }

  async #readHeader(
    file: FileHandle,
    container: "gguf" | "safetensors" | "safetensors-index",
    { input, reportBudget, signal }: ModelInspection,
    size: number,
    retainProgress: (progress: ModelArtifactPartial) => void,
  ) {
    const reader = new ModelHeaderReader(file, size, signal);
    const format = container;
    const partial: ModelArtifactPartial = {
      kind: "model-artifact-partial",
      artifact: {
        path: input.path,
        observed_file_size: size,
        header_sha256: null,
        sha256: null,
        file_identity: "unverified",
      },
      format,
      version: null,
      byte_order: null,
      alignment: null,
      declared_metadata_count: null,
      declared_tensor_count: null,
      metadata: [],
      tensor_declarations: [],
      tensors: [],
      coverage: {
        header: "partial",
        metadata: "not-started",
        tensors: "not-started",
      },
      limitations: [
        "This partial observation contains only rows fully parsed before the interrupted read.",
        "Header and full-file digests and final file identity are unknown because finalization did not complete.",
        "No model behavior or tensor payload values were interpreted.",
      ],
    };
    retainProgress(partial);
    const { padding_ranges, ...parsed } =
      format === "gguf"
        ? await new GgufHeader(reader, reportBudget).read({
            metadata: partial.metadata,
            tensorDeclarations: partial.tensor_declarations,
            onHeader: (info) => {
              partial.version = info.version;
              partial.byte_order = info.byte_order;
              partial.declared_metadata_count = info.declared_metadata_count;
              partial.declared_tensor_count = info.declared_tensor_count;
              partial.coverage.metadata = "partial";
            },
            onAlignment: (alignment) => {
              partial.alignment = alignment;
            },
            onTensorDirectoryStart: () => {
              partial.coverage.metadata = "complete";
              partial.coverage.tensors = "partial";
            },
            onLimitation: (message) => partial.limitations.push(message),
          })
        : {
            ...(format === "safetensors-index"
              ? await readSafetensorsIndex(reader, reportBudget, {
                  metadata: partial.metadata,
                  onMappingsStart: (limitations) => {
                    partial.coverage.metadata = "partial";
                    partial.limitations.push(...limitations);
                  },
                })
              : await readSafetensorsHeader(reader, reportBudget, partial)),
            unindexed_bytes: 0,
            padding_ranges: [],
          };
    partial.version = parsed.version;
    partial.byte_order = parsed.byte_order;
    partial.alignment = parsed.alignment;
    partial.metadata = parsed.metadata;
    if ("shard_index" in parsed) partial.shard_index = parsed.shard_index;
    partial.declared_metadata_count = parsed.metadata.length;
    partial.declared_tensor_count = parsed.tensors.length;
    partial.tensor_declarations = [];
    partial.tensors = parsed.tensors;
    partial.limitations = [
      ...new Set([...partial.limitations, ...parsed.limitations]),
    ];
    partial.coverage = {
      header: "complete",
      metadata: "complete",
      tensors: "complete",
    };
    const padding = new GgufPaddingCheck(padding_ranges);
    const hashes = await reader
      .finish(input.hash === "full", padding)
      .finally(() => {
        partial.limitations.push(...padding.limitations);
      });
    return {
      ...parsed,
      format,
      header_length: reader.position,
      ...hashes,
      unindexed_bytes:
        parsed.unindexed_bytes === null
          ? null
          : parsed.unindexed_bytes + padding.nonzeroBytes,
      limitations: [...parsed.limitations, ...padding.limitations],
    };
  }
}
