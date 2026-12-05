import { BAML_PROVIDER_IDENTITY } from "./BamlProviderIdentity.js";
import {
  selectedFileRequirement,
  artifactFilePrimaryFacts,
  closeArtifactResources,
  projectStableArtifactFailure,
  type StableArtifactSnapshot,
  readStableArtifact,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { BamlPort } from "../../ports/managed/BamlPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  BAML_FORMAT,
  bamlBudgetLimit,
  type BamlReadBudget,
  type InspectBamlInput,
} from "../../domain/managed/baml.js";
import { decodeBaml } from "../../domain/managed/bamlDecoder.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { err, ok } from "../../domain/result.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";

const OPERATION = "inspect_baml";

/** The decoder's limits are named after the caller's budgets. */
const isBudget = (name: string): name is BamlReadBudget =>
  name === "max_records" ||
  name === "max_elements" ||
  name === "max_text_bytes";

const recovery = (
  input: InspectBamlInput,
  parameter: BamlReadBudget,
  required?: number | bigint,
) => ({
  retryable: false as const,
  limit: {
    ...bamlBudgetLimit(parameter, input[parameter]),
    ...(typeof required === "number" ? { required_value: required } : {}),
  },
});

const failureFor = (
  cause: unknown,
  input: InspectBamlInput,
  snapshot?: StableArtifactSnapshot,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  return projectStableArtifactFailure(
    cause,
    classifyProviderFailure(
      facts.cause,
      offlineArtifactFailureDialect(facts, {
        operation: OPERATION,
        providerId: BAML_PROVIDER_IDENTITY.id,
        path: input.path,
        description: "BAML",
        recognise: (failure) => {
          if (!isParseLimit(failure, BAML_FORMAT)) return undefined;
          const { name, required } = failure.failure.limit;
          if (!isBudget(name)) return undefined;
          return parseLimitConstraint(
            OPERATION,
            "capacity",
            failure,
            recovery(input, name, required),
          );
        },
        fileSize: (failure) =>
          parseLimitConstraint(
            OPERATION,
            "file-size",
            decodeLimit(
              BAML_FORMAT,
              failure.message,
              { name: "max_file_bytes", maximum: input.max_file_bytes },
              { cause: failure },
            ),
            {
              retryable: false,
              limit: {
                ...bamlBudgetLimit("max_file_bytes", input.max_file_bytes),
                ...selectedFileRequirement(failure),
              },
            },
          ),
      }),
    ),
    input.path,
    BAML_PROVIDER_IDENTITY.id,
    OPERATION,
    snapshot,
  );
};

/** Portable BAML reader over one bounded, identity-checked regular file. */
export class BamlProvider implements BamlPort {
  readonly identity = BAML_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      BAML_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(input: InspectBamlInput, options?: ExecutionOptions) {
    let snapshot: StableArtifactSnapshot | undefined;
    try {
      snapshot = await this.#resources.run(() =>
        readStableArtifact(
          input.path,
          input.max_file_bytes,
          options?.signal,
          undefined,
          this.#resources,
        ),
      );
      return ok(
        decodeBaml(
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
