import { inspectScopedBufferedArtifact } from "../../providers/inspectBufferedArtifact.js";
import { BAML_PROVIDER_IDENTITY } from "./BamlProviderIdentity.js";
import {
  closeArtifactScope,
  assertArtifactReadActive,
  yieldArtifactRead,
  type StableArtifactSnapshot,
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
import { decodeBamlSteps } from "../../domain/managed/bamlDecoder.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import { artifactFileSizeConstraintFor } from "../../providers/offlineArtifactFailure.js";

const OPERATION = "inspect_baml";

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
  return projectOfflineArtifactFailure(
    cause,
    {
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
      fileSize: artifactFileSizeConstraintFor(OPERATION, BAML_FORMAT, () =>
        bamlBudgetLimit("max_file_bytes", input.max_file_bytes),
      ),
    },
    snapshot,
  );
};

export class BamlProvider implements BamlPort {
  readonly identity = BAML_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      BAML_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  inspect(input: InspectBamlInput, options?: ExecutionOptions) {
    const signal = options?.signal;
    return inspectScopedBufferedArtifact(
      this.#resources,
      input,
      options,
      async (bytes, artifact, selected) => {
        assertArtifactReadActive(signal);
        const steps = decodeBamlSteps(bytes, artifact, selected);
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
      failureFor,
    );
  }
}
