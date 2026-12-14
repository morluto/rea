import {
  closeArtifactScope,
  selectedFileRequirement,
  assertArtifactReadActive,
  type StableArtifactSnapshot,
  ArtifactResourceScope,
} from "../../resources/index.js";
import { inspectScopedBufferedArtifact } from "../../providers/inspectBufferedArtifact.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import { nativeStructureConstraint } from "../../domain/native/nativeStructureBudget.js";
import type { NativeBuildProvenancePort } from "../../ports/binaryDiagnostics/NativeBuildProvenancePort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import {
  nativeBuildProvenanceFileLimit,
  type InspectNativeBuildProvenanceInput,
} from "../../domain/native/nativeBuildProvenance.js";
import { NATIVE_BUILD_PROVENANCE_PROVIDER } from "../../domain/investigationProviders.js";
import { readNativeBuildProvenance } from "./NativeBuildProvenanceReaders.js";

const OPERATION = "inspect_native_build_provenance";

/** Decode one stable file while the shared owner retains its cleanup and identity. */
export class NativeBuildProvenanceProvider implements NativeBuildProvenancePort {
  readonly identity = NATIVE_BUILD_PROVENANCE_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      NATIVE_BUILD_PROVENANCE_PROVIDER,
      OPERATION,
    );
  }

  inspect(
    input: InspectNativeBuildProvenanceInput,
    options?: ExecutionOptions,
  ) {
    return inspectScopedBufferedArtifact(
      this.#resources,
      input,
      options,
      (bytes, artifact) => {
        assertArtifactReadActive(options?.signal);
        const report = readNativeBuildProvenance(bytes, artifact, {
          signal: options?.signal,
          structureBytes: input.max_structure_bytes,
          maxFindings: input.max_findings,
          offset: input.offset,
          limit: input.limit,
        });
        assertArtifactReadActive(options?.signal);
        return report;
      },
      nativeBuildProvenanceFailure,
    );
  }
}

const nativeBuildProvenanceFailure = (
  cause: unknown,
  input: InspectNativeBuildProvenanceInput,
  snapshot?: StableArtifactSnapshot,
) =>
  projectOfflineArtifactFailure(
    cause,
    {
      providerId: NATIVE_BUILD_PROVENANCE_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "image",
      recognise: (failure) =>
        nativeStructureConstraint(OPERATION, failure, input.path),
      fileSize: (failure) =>
        parseLimitConstraint(
          OPERATION,
          "file-size",
          decodeLimit(
            "native image",
            failure.message,
            { name: "max_file_bytes", maximum: input.max_file_bytes },
            { cause: failure },
          ),
          {
            retryable: false,
            limit: {
              ...nativeBuildProvenanceFileLimit(input.max_file_bytes),
              ...selectedFileRequirement(failure),
            },
          },
        ),
    },
    snapshot,
  );
