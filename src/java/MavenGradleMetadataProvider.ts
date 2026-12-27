import { inspectScopedBufferedArtifact } from "../providers/inspectBufferedArtifact.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  closeArtifactScope,
  assertArtifactReadActive,
  yieldArtifactRead,
  translateArtifactFailure,
  type StableArtifactSnapshot,
} from "../resources/index.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../domain/parseFailureAnalysisError.js";
import { xmlElementDepthConstraint } from "../domain/xmlDocument.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { ArtifactOperationError } from "../domain/artifactOperationError.js";
import {
  mavenGradleFileBytesLimit,
  mavenGradleReportLimit,
  mavenGradleReportLimits,
  MAVEN_GRADLE_REPORT_LIMIT_BOUNDS,
  type MavenGradleReportLimitField,
  type InspectMavenGradleMetadataInput,
} from "../domain/java/mavenGradleMetadata.js";
import { MAVEN_GRADLE_METADATA_FORMAT } from "./MavenGradleMetadata.errors.js";
import { MAVEN_GRADLE_METADATA_PROVIDER_IDENTITY } from "./MavenGradleMetadataProviderIdentity.js";
import { parseMavenGradleMetadataSteps } from "./MavenGradleMetadataParser.js";
import { projectOfflineArtifactFailure } from "../providers/classifyProviderFailure.js";
import { artifactFileSizeConstraintFor } from "../providers/offlineArtifactFailure.js";

const OPERATION = "inspect_maven_gradle_metadata";

export class MavenGradleMetadataProvider {
  readonly identity = MAVEN_GRADLE_METADATA_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      MAVEN_GRADLE_METADATA_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  inspect(
    input: InspectMavenGradleMetadataInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    const signal = options?.signal;
    return inspectScopedBufferedArtifact(
      this.#resources,
      input,
      options,
      async (bytes, artifact) => {
        assertArtifactReadActive(signal);
        const steps = parseMavenGradleMetadataSteps(
          bytes,
          artifact,
          mavenGradleReportLimits(input.report_limits),
        );
        try {
          for (;;) {
            const next = steps.next();
            if (signal !== undefined) await yieldArtifactRead(signal);
            if (next.done) return next.value;
          }
        } finally {
          steps.return(undefined as never);
        }
      },
      mavenGradleMetadataFailure,
    );
  }
}

const REPORT_LIMIT_FIELDS = Object.keys(
  MAVEN_GRADLE_REPORT_LIMIT_BOUNDS,
) as MavenGradleReportLimitField[];

const mavenGradleMetadataFailure = (
  cause: unknown,
  input: InspectMavenGradleMetadataInput,
  snapshot?: StableArtifactSnapshot,
) => {
  return projectOfflineArtifactFailure(
    cause,
    {
      operation: OPERATION,
      providerId: MAVEN_GRADLE_METADATA_PROVIDER_IDENTITY.id,
      path: input.path,
      description: "Maven POM or Gradle module metadata",
      recognise: (failure) => {
        const depth = xmlElementDepthConstraint(OPERATION, input.path, failure);
        if (depth !== undefined) return depth;
        if (!isParseLimit(failure, MAVEN_GRADLE_METADATA_FORMAT))
          return undefined;
        const { name, maximum, required } = failure.failure.limit;
        const field = REPORT_LIMIT_FIELDS.find((field) => field === name);
        const baseLimit =
          field === undefined
            ? undefined
            : mavenGradleReportLimit(field, maximum);
        const isEarlyStopCount =
          field === "xml_nodes" ||
          field === "unresolved_records" ||
          field === "repeated_variant_name_chars";
        const limit =
          baseLimit === undefined
            ? undefined
            : {
                ...baseLimit,
                ...(typeof required === "number" &&
                (!isEarlyStopCount || required > baseLimit.maximum)
                  ? { required_value: required }
                  : {}),
              };
        return parseLimitConstraint(OPERATION, "memory", failure, {
          path: input.path,
          retryable: false,
          ...(limit === undefined ? { limit: undefined } : { limit }),
        });
      },
      fileSize: artifactFileSizeConstraintFor(
        OPERATION,
        MAVEN_GRADLE_METADATA_FORMAT,
        () => mavenGradleFileBytesLimit(input.max_file_bytes),
      ),
      unclassified: (failure, origin) =>
        origin === "owned-or-classified" &&
        failure instanceof ArtifactReaderFailure
          ? translateArtifactFailure(OPERATION, input.path, failure)
          : new ArtifactOperationError(
              OPERATION,
              "io",
              undefined,
              errorMessage(failure),
              { cause: failure },
            ),
    },
    snapshot,
  );
};
