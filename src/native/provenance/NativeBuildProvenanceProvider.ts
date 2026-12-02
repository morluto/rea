import {
  closeArtifactResources,
  projectStableArtifactFailure,
  readStableArtifact,
  artifactFilePrimaryFacts,
  assertArtifactReadActive,
  type StableArtifactSnapshot,
  ArtifactResourceScope,
} from "../../resources/index.js";
import { isNativeStructureFailure } from "../../domain/binaryContainer.js";
import { nativeStructureConstraint } from "../../domain/native/nativeStructureBudget.js";
import type { NativeBuildProvenancePort } from "../../ports/binaryDiagnostics/NativeBuildProvenancePort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";
import {
  nativeBuildProvenanceFileLimit,
  type InspectNativeBuildProvenanceInput,
} from "../../domain/native/nativeBuildProvenance.js";
import { err, ok } from "../../domain/result.js";
import { NATIVE_BUILD_PROVENANCE_PROVIDER } from "../../domain/investigationProviders.js";
import { readNativeBuildProvenance } from "./NativeBuildProvenanceReaders.js";

const OPERATION = "inspect_native_build_provenance";

/** Portable ELF, PE, and thin Mach-O build provenance reader over one stable regular file. */
export class NativeBuildProvenanceProvider implements NativeBuildProvenancePort {
  readonly identity = NATIVE_BUILD_PROVENANCE_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      NATIVE_BUILD_PROVENANCE_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: InspectNativeBuildProvenanceInput,
    options?: ExecutionOptions,
  ) {
    let snapshot: StableArtifactSnapshot | undefined;
    try {
      return await this.#resources.run(async () => {
        snapshot = await readStableArtifact(
          input.path,
          input.max_file_bytes,
          options?.signal,
          undefined,
          this.#resources,
        );
        assertArtifactReadActive(options?.signal);
        const report = readNativeBuildProvenance(
          snapshot.bytes,
          {
            path: input.path,
            sha256: snapshot.sha256,
            bytes: snapshot.bytes.length,
          },
          {
            signal: options?.signal,
            structureBytes: input.max_structure_bytes,
            offset: input.offset,
            limit: input.limit,
          },
        );
        assertArtifactReadActive(options?.signal);
        return ok(report);
      });
    } catch (cause) {
      return err(nativeBuildProvenanceFailure(cause, input, snapshot));
    }
  }
}

const nativeBuildProvenanceFailure = (
  cause: unknown,
  input: InspectNativeBuildProvenanceInput,
  snapshot?: StableArtifactSnapshot,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  const primary = classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, {
      providerId: NATIVE_BUILD_PROVENANCE_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "image",
      recognise: (failure) =>
        isNativeStructureFailure(failure)
          ? nativeStructureConstraint(OPERATION, failure, input.path)
          : undefined,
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
            limit: nativeBuildProvenanceFileLimit(input.max_file_bytes),
          },
        ),
    }),
  );
  return projectStableArtifactFailure(
    cause,
    primary,
    input.path,
    NATIVE_BUILD_PROVENANCE_PROVIDER.id,
    OPERATION,
    snapshot,
  );
};
