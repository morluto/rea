import { inspectScopedBufferedArtifact } from "../providers/inspectBufferedArtifact.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactFilePrimaryFacts,
  closeArtifactResources,
  projectStableArtifactFailure,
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
import { parseMavenGradleMetadata } from "./MavenGradleMetadataParser.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  artifactFileSizeConstraint,
  offlineArtifactFailureDialect,
} from "../providers/offlineArtifactFailure.js";

const OPERATION = "inspect_maven_gradle_metadata";

/** Portable parser over one bounded, identity-checked POM or module-metadata file. */
/**
 * Satisfies the application's MavenGradleMetadataPort structurally;
 * composition checks the fit, so this provider does not import the
 * application layer.
 */
export class MavenGradleMetadataProvider {
  readonly identity = MAVEN_GRADLE_METADATA_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      MAVEN_GRADLE_METADATA_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  inspect(
    input: InspectMavenGradleMetadataInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    return inspectScopedBufferedArtifact(
      this.#resources,
      input,
      options,
      (bytes, artifact) =>
        parseMavenGradleMetadata(
          bytes,
          artifact,
          mavenGradleReportLimits(input.report_limits),
        ),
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
  const facts = artifactFilePrimaryFacts(cause);
  return projectStableArtifactFailure(
    cause,
    classifyProviderFailure(
      facts.cause,
      offlineArtifactFailureDialect(facts, {
        operation: OPERATION,
        providerId: MAVEN_GRADLE_METADATA_PROVIDER_IDENTITY.id,
        path: input.path,
        description: "Maven POM or Gradle module metadata",
        recognise: (failure) => {
          const depth = xmlElementDepthConstraint(
            OPERATION,
            input.path,
            failure,
          );
          if (depth !== undefined) return depth;
          if (!isParseLimit(failure, MAVEN_GRADLE_METADATA_FORMAT))
            return undefined;
          const { name, maximum, required } = failure.failure.limit;
          const field = REPORT_LIMIT_FIELDS.find((field) => field === name);
          const limit =
            field === undefined
              ? undefined
              : mavenGradleReportLimit(field, maximum);
          return parseLimitConstraint(OPERATION, "memory", failure, {
            path: input.path,
            retryable: false,
            ...(limit === undefined
              ? {}
              : {
                  limit,
                  remediationAction:
                    maximum < limit.maximum &&
                    (required === undefined || required <= limit.maximum)
                      ? `Pass a larger ${limit.parameter}${required === undefined ? "" : ` (at least ${String(required)})`} on the next call for the same document; no restart is required.`
                      : `${limit.parameter} cannot exceed ${String(limit.maximum)}, which does not admit this document; select a document within that bound.`,
                }),
          });
        },
        fileSize: (failure) =>
          artifactFileSizeConstraint(
            OPERATION,
            MAVEN_GRADLE_METADATA_FORMAT,
            failure,
            mavenGradleFileBytesLimit(input.max_file_bytes),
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
      }),
    ),
    input.path,
    MAVEN_GRADLE_METADATA_PROVIDER_IDENTITY.id,
    OPERATION,
    snapshot,
  );
};
