import { decodeLimit } from "../../domain/parseFailure.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import {
  FIRMWARE_MMIO_BUDGETS,
  firmwareMmioBudgetLimit,
  isLiteralPoolArchitecture,
  type FirmwareMmioBudgetParameter,
  type InspectFirmwareMmioInput,
} from "../../domain/firmware/firmwareMmio.js";
import { FIRMWARE_MMIO_PROVIDER } from "../../domain/investigationProviders.js";
import { err, ok } from "../../domain/result.js";
import { xmlElementDepthConstraint } from "../../domain/xmlDocument.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { FirmwareMmioPort } from "../../ports/binaryDiagnostics/FirmwareMmioPort.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";
import {
  ArtifactResourceScope,
  artifactFilePrimaryFacts,
  closeArtifactResources,
  projectStableArtifactFailure,
  type StableArtifactFileSystem,
} from "../../resources/index.js";
import { inspectLiteralPools } from "./literalPoolInspection.js";
import { OPERATION, type MmioInspectionProgress } from "./mmioInspection.js";
import { inspectSplitImmediate } from "./splitImmediateInspection.js";

const FORMAT = "firmware-mmio";

/** Portable literal-pool and split-immediate firmware MMIO disassembler over one regular file. */
export class FirmwareMmioProvider implements FirmwareMmioPort {
  readonly identity = FIRMWARE_MMIO_PROVIDER;
  readonly #resources = new ArtifactResourceScope();
  readonly #fileSystem: StableArtifactFileSystem | undefined;

  constructor(options?: { readonly fileSystem?: StableArtifactFileSystem }) {
    this.#fileSystem = options?.fileSystem;
  }

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      FIRMWARE_MMIO_PROVIDER,
      OPERATION,
    );
  }

  async inspect(input: InspectFirmwareMmioInput, options?: ExecutionOptions) {
    const progress: MmioInspectionProgress = {};
    const { architecture } = input;
    try {
      return await this.#resources.run(async () =>
        ok(
          isLiteralPoolArchitecture(architecture)
            ? await inspectLiteralPools(
                { ...input, architecture },
                options,
                this.#resources,
                progress,
              )
            : await inspectSplitImmediate(
                { ...input, architecture },
                options,
                this.#resources,
                this.#fileSystem,
                progress,
              ),
        ),
      );
    } catch (cause) {
      return err(mmioFailure(cause, input, progress));
    }
  }
}

const budgetLimit = (
  parameter: FirmwareMmioBudgetParameter,
  effectiveValue: number,
  required: number | bigint | undefined,
) => ({
  ...firmwareMmioBudgetLimit(parameter, effectiveValue),
  ...(typeof required === "number" &&
  required <= FIRMWARE_MMIO_BUDGETS[parameter].maximum
    ? { required_value: required }
    : {}),
});

const mmioFailure = (
  cause: unknown,
  input: InspectFirmwareMmioInput,
  progress: MmioInspectionProgress,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  const primary = classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, {
      providerId: FIRMWARE_MMIO_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "firmware MMIO instruction stream",
      fallbackMessage: "Firmware MMIO inspection failed.",
      recognise: (failure) => {
        const depth = xmlElementDepthConstraint(OPERATION, undefined, failure);
        if (depth !== undefined) return depth;
        if (isParseLimit(failure, "cmsis-svd")) {
          const { name, required } = failure.failure.limit;
          if (name === "max_svd_expanded_chars") {
            return parseLimitConstraint(OPERATION, "memory", failure, {
              retryable: false,
              limit: budgetLimit(
                "max_svd_expanded_chars",
                input.max_svd_expanded_chars,
                required,
              ),
            });
          }
          return parseLimitConstraint(OPERATION, "capacity", failure, {
            retryable: false,
            limit: budgetLimit(
              "max_svd_xml_nodes",
              input.max_svd_xml_nodes,
              required,
            ),
          });
        }
        if (isParseLimit(failure, FORMAT)) {
          return parseLimitConstraint(OPERATION, "memory", failure, {
            retryable: false,
            limit: budgetLimit(
              "max_representation_bytes",
              input.max_representation_bytes,
              failure.failure.limit.required,
            ),
          });
        }
        return undefined;
      },
      fileSize: (failure) => {
        const requiredBytes =
          failure.observedBytes === undefined
            ? undefined
            : failure.observedBytes <= BigInt(Number.MAX_SAFE_INTEGER)
              ? Number(failure.observedBytes)
              : failure.observedBytes;
        return parseLimitConstraint(
          OPERATION,
          "file-size",
          decodeLimit(
            FORMAT,
            failure.message,
            {
              name: "max_file_bytes",
              maximum: input.max_file_bytes,
              ...(requiredBytes === undefined
                ? {}
                : { required: requiredBytes }),
            },
            { cause: failure },
          ),
          {
            retryable: false,
            limit: budgetLimit(
              "max_file_bytes",
              input.max_file_bytes,
              requiredBytes,
            ),
          },
        );
      },
    }),
  );
  if (progress.completed !== undefined) {
    primary.retainPartialObservation(progress.completed);
  }
  return projectStableArtifactFailure(
    cause,
    primary,
    input.path,
    FIRMWARE_MMIO_PROVIDER.id,
    OPERATION,
    progress.observed,
  );
};
