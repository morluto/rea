import {
  closeArtifactScope,
  translateArtifactFailure,
  type StableArtifactSnapshot,
  readStableArtifact,
  completedStableArtifactObservation,
  ArtifactResourceScope,
} from "../resources/index.js";
import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "../providers/classifyProviderFailure.js";
import type { CanonicalizePort } from "../ports/canonicalize/CanonicalizePort.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import { parameterFileSizeConstraint } from "../domain/analysisErrorCore.js";
import {
  canonicalizeBudgetLimit,
  CANONICALIZE_SAMPLE_UNITS,
  type CanonicalizeArtifactInput,
} from "../domain/canonicalize/canonicalizeArtifact.js";
import { canonicalizeArtifactFacts } from "../domain/canonicalize/engine.js";
import {
  unrecognizedRequestedFacts,
  type NormalizedArtifactFacts,
  type NormalizerBudget,
} from "../domain/canonicalize/normalizer.js";
import { canonicalizeAsarBytes, looksLikeAsar } from "./asarCanonicalize.js";
import { err, ok } from "../domain/result.js";
import { CANONICALIZE_PROVIDER } from "../domain/investigationProviders.js";

const OPERATION = "canonicalize_artifact";

export class CanonicalizeProvider implements CanonicalizePort {
  readonly identity = CANONICALIZE_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      CANONICALIZE_PROVIDER,
      OPERATION,
    );
  }

  async canonicalize(
    input: CanonicalizeArtifactInput,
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
        const budget: NormalizerBudget = {
          maxFacts: input.max_facts,
          maxDepth: input.max_depth,
          sampleUnits: CANONICALIZE_SAMPLE_UNITS,
        };
        const facts = await this.#canonicalizeBytes(
          snapshot.bytes,
          input.format,
          budget,
          options?.signal,
        );
        return ok({
          artifact: {
            path: input.path,
            sha256: snapshot.sha256,
            bytes: snapshot.bytes.length,
          },
          requested_format: input.format,
          ...facts,
        });
      });
    } catch (cause) {
      const failure = classifyProviderFailure(
        cause,
        canonicalizeFailureDialect(input),
      );
      if (failure.partialObservation === undefined && snapshot !== undefined) {
        const observation = completedStableArtifactObservation(
          cause,
          input.path,
          snapshot,
        );
        if (observation !== undefined)
          failure.retainPartialObservation(observation);
      }
      return err(failure);
    }
  }

  async #canonicalizeBytes(
    bytes: Buffer,
    format: CanonicalizeArtifactInput["format"],
    budget: NormalizerBudget,
    signal: AbortSignal | undefined,
  ): Promise<NormalizedArtifactFacts> {
    if (format === "asar")
      return looksLikeAsar(bytes)
        ? canonicalizeAsarBytes(bytes, budget, signal)
        : unrecognizedRequestedFacts("asar");
    if (format === "auto" && looksLikeAsar(bytes))
      return canonicalizeAsarBytes(bytes, budget, signal);
    return canonicalizeArtifactFacts(bytes, format, budget);
  }
}

const canonicalizeFailureDialect = (
  input: CanonicalizeArtifactInput,
): ProviderFailureDialect => ({
  providerId: CANONICALIZE_PROVIDER.id,
  operation: OPERATION,
  file: {
    path: input.path,
    description: "artifact",
    fileSize: (failure, details) =>
      parameterFileSizeConstraint(
        OPERATION,
        failure.message,
        canonicalizeBudgetLimit("max_file_bytes", input.max_file_bytes),
        failure.observedBytes,
        details,
      ),
    retainCompletedIdentity: true,
  },
  unclassified: (cause) =>
    translateArtifactFailure(OPERATION, input.path, cause),
});
