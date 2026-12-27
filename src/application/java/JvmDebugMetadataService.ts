import {
  jvmDebugArtifactObservation,
  readJvmDebugArtifact,
} from "../../artifacts/JvmDebugArtifactReader.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  cancelledBy,
  unrecognizedTarget,
} from "../../domain/analysisErrorCore.js";
import { MAXIMUM_AGENT_RESULT_BUDGET_BYTES } from "../../domain/analysisResourceLimits.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  MAX_JVM_CLASS_IDENTITY_BYTES,
  hasJvmClassHeader,
  readJvmClassDebugMetadataSteps,
} from "../../domain/java/jvmClassFile.js";
import {
  JVM_DEBUG_METADATA_OPERATION as operation,
  JVM_DEBUG_METADATA_PROVIDER,
  inspectJvmDebugMetadataInputSchema,
  jvmDebugMetadataReportSchema,
} from "../../domain/java/jvmDebugMetadataReport.js";
import { err, type Result } from "../../domain/result.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import {
  ArtifactResourceScope,
  artifactFileCeilingConstraint,
  malformedArtifact,
  translateArtifactFailure,
} from "../../resources/index.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import {
  callerAnalysisParameters,
  parseAnalysisInput,
} from "../AnalysisInput.js";
import { completeProviderEvidence } from "../ProviderOperationExecution.js";

const limits = [
  "SourceFile is a compiler declaration. No supplied source file or URL was resolved or verified.",
  "SourceDebugExtension is opaque. Its byte range is relative to the selected class.",
  "Local scopes are half-open bytecode ranges. Ambiguity and slot reuse lists describe the rows in this page.",
  "Original debug tables are separate from source locations inferred by a decompiler.",
];

export class JvmDebugMetadataService {
  readonly #resources = new ArtifactResourceScope();

  constructor(
    private readonly environment: Readonly<NodeJS.ProcessEnv> = process.env,
  ) {}

  close(): Promise<void> {
    return this.#resources.close();
  }

  async inspect(
    raw: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const { signal } = options;
    const input = parseAnalysisInput(
      operation,
      raw,
      inspectJvmDebugMetadataInputSchema,
      signal,
    );
    if (!input.ok) return input;
    const args = input.value;
    const { path } = args;
    const source = await readJvmDebugArtifact(
      path,
      args.jar_class,
      this.#resources,
      this.environment,
      signal,
    ).then(
      (value) => ({ ok: true as const, value }),
      (cause: unknown) =>
        err(
          classifyProviderFailure(cause, {
            providerId: JVM_DEBUG_METADATA_PROVIDER.id,
            operation,
            file: {
              path,
              description: ".class file or JAR",
              retainCompletedIdentity: true,
              fileSize: (failure) =>
                artifactFileCeilingConstraint(
                  operation,
                  failure,
                  {
                    name: "JVM class identity scan",
                    bytes: MAX_JVM_CLASS_IDENTITY_BYTES,
                  },
                  { max_class_bytes: MAX_JVM_CLASS_IDENTITY_BYTES },
                ),
            },
            unclassified: (failure) =>
              translateArtifactFailure(operation, path, failure),
          }),
        ),
    );
    if (!source.ok) return source;
    const { bytes, digest, selectedEntry } = source.value;
    const observation = jvmDebugArtifactObservation(path, source.value);
    if (signal?.aborted)
      return err(
        cancelledBy(operation, signal, { partialObservation: observation }),
      );
    const steps = readJvmClassDebugMetadataSteps(bytes, {
      ...(args.method_name === undefined
        ? {}
        : { methodName: args.method_name }),
      ...(args.descriptor === undefined ? {} : { descriptor: args.descriptor }),
      methodOffset: args.method_offset,
      methodLimit: args.method_limit,
      rowOffset: args.row_offset,
      rowLimit: args.row_limit,
      extensionOffset: args.extension_offset,
      extensionLimit: args.extension_limit,
      maxReportBytes: MAXIMUM_AGENT_RESULT_BUDGET_BYTES / 4,
    });
    let step;
    try {
      do {
        step = steps.next();
        if (signal !== undefined) {
          await dispatchQueuedInterrupts();
          if (signal.aborted)
            return err(
              cancelledBy(operation, signal, {
                partialObservation: observation,
              }),
            );
        }
      } while (!step.done);
    } finally {
      steps.return(null);
    }
    const debug = step.value;
    if (debug === null)
      return err(
        hasJvmClassHeader(bytes)
          ? translateArtifactFailure(
              operation,
              path,
              malformedArtifact(
                "jvm-class",
                "The selected class structure is malformed or incomplete.",
                { partialObservation: observation },
              ),
            )
          : unrecognizedTarget(
              operation,
              path,
              "jvm-class",
              "The selected bytes do not have a supported JVM class header.",
              { partialObservation: observation },
            ),
      );
    const result = jvmDebugMetadataReportSchema.parse({
      ...debug,
      artifact: observation.artifact,
      selected_entry: selectedEntry,
      runtime_execution: "not-performed",
      limitations: limits,
    });
    return completeProviderEvidence(
      createEvidence(
        {
          path,
          sha256: digest.sha256,
          format: selectedEntry === null ? "jvm-class" : "jar",
        },
        JVM_DEBUG_METADATA_PROVIDER,
        {
          operation,
          predicateType: "rea.jvm-debug-metadata",
          parameters: callerAnalysisParameters(raw)(args),
          result,
          confidence: "observed",
          limitations: result.limitations,
          locations: [{ kind: "artifact-path", path }],
        },
      ),
      signal,
    );
  }
}
