import { PROTOBUF_DESCRIPTORS_PROVIDER_IDENTITY } from "./ProtobufDescriptorsProviderIdentity.js";
import {
  artifactFilePrimaryFacts,
  closeArtifactResources,
  projectStableArtifactFailure,
  selectedFileRequirement,
  type StableArtifactSnapshot,
  readStableArtifact,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { ProtobufDescriptorsPort } from "../../ports/managed/ProtobufDescriptorsPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  DEFAULT_MANAGED_REPRESENTATION_BYTES,
  DEFAULT_MANAGED_SNAPSHOT_BYTES,
  managedRepresentationLimit,
  managedSnapshotLimit,
} from "../../domain/managed/managedInspectionLimits.js";
import {
  PROTOBUF_DESCRIPTORS_FORMAT,
  protobufDescriptorBudgetLimit,
  protobufDescriptorDepthLimit,
  type RecoverProtobufDescriptorsInput,
} from "../../domain/managed/protobufDescriptors.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { err, ok } from "../../domain/result.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";
import { recoverProtobufDescriptors } from "./ManagedProtobufDescriptors.js";

const OPERATION = "recover_protobuf_descriptors";

const failureFor = (
  cause: unknown,
  input: RecoverProtobufDescriptorsInput,
  snapshot?: StableArtifactSnapshot,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  const snapshotBytes =
    input.max_snapshot_bytes ?? DEFAULT_MANAGED_SNAPSHOT_BYTES;
  return projectStableArtifactFailure(
    cause,
    classifyProviderFailure(
      facts.cause,
      offlineArtifactFailureDialect(facts, {
        operation: OPERATION,
        providerId: PROTOBUF_DESCRIPTORS_PROVIDER_IDENTITY.id,
        path: input.path,
        description: "managed assembly",
        recognise: (failure) => {
          if (!isParseLimit(failure, PROTOBUF_DESCRIPTORS_FORMAT))
            return undefined;
          const { name } = failure.failure.limit;
          const limit =
            name === "max_descriptor_bytes"
              ? protobufDescriptorBudgetLimit(input.max_descriptor_bytes)
              : name === "max_descriptor_depth"
                ? protobufDescriptorDepthLimit(input.max_descriptor_depth)
                : name === "max_metadata_representation_bytes"
                  ? managedRepresentationLimit(
                      input.max_metadata_representation_bytes ??
                        DEFAULT_MANAGED_REPRESENTATION_BYTES,
                    )
                  : undefined;
          if (limit === undefined) return undefined;
          return parseLimitConstraint(OPERATION, "memory", failure, {
            retryable: false,
            limit,
          });
        },
        fileSize: (failure) =>
          parseLimitConstraint(
            OPERATION,
            "file-size",
            decodeLimit(
              PROTOBUF_DESCRIPTORS_FORMAT,
              failure.message,
              { name: "max_snapshot_bytes", maximum: snapshotBytes },
              { cause: failure },
            ),
            {
              retryable: false,
              limit: {
                ...managedSnapshotLimit(snapshotBytes),
                ...selectedFileRequirement(failure),
              },
            },
          ),
      }),
    ),
    input.path,
    PROTOBUF_DESCRIPTORS_PROVIDER_IDENTITY.id,
    OPERATION,
    snapshot,
  );
};

/** Descriptor recovery over one bounded, identity-checked managed assembly. */
export class ProtobufDescriptorsProvider implements ProtobufDescriptorsPort {
  readonly identity = PROTOBUF_DESCRIPTORS_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      PROTOBUF_DESCRIPTORS_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(
    input: RecoverProtobufDescriptorsInput,
    options?: ExecutionOptions,
  ) {
    let snapshot: StableArtifactSnapshot | undefined;
    try {
      snapshot = await this.#resources.run(() =>
        readStableArtifact(
          input.path,
          input.max_snapshot_bytes ?? DEFAULT_MANAGED_SNAPSHOT_BYTES,
          options?.signal,
          undefined,
          this.#resources,
        ),
      );
      return ok(
        recoverProtobufDescriptors(
          snapshot.bytes,
          {
            path: input.path,
            sha256: snapshot.sha256,
            bytes: snapshot.bytes.length,
          },
          input,
        ),
      );
    } catch (cause) {
      return err(failureFor(cause, input, snapshot));
    }
  }
}
