import { inspectScopedBufferedArtifact } from "../../providers/inspectBufferedArtifact.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import {
  assertArtifactReadActive,
  closeArtifactScope,
  yieldArtifactRead,
  type StableArtifactSnapshot,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { DevicetreePort } from "../../ports/binaryDiagnostics/DevicetreePort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { parameterFileSizeConstraint } from "../../domain/analysisErrorCore.js";
import {
  DEVICETREE_READ_BUDGETS,
  devicetreeReadBudgetLimit,
  type DevicetreeReadBudget,
  type InspectDevicetreeInput,
} from "../../domain/firmware/devicetree.js";
import { DEVICETREE_PROVIDER } from "../../domain/investigationProviders.js";
import {
  DEVICETREE_FORMAT,
  parseDevicetreeSteps,
} from "../../domain/firmware/devicetreeParser.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";

const OPERATION = "inspect_devicetree";

const devicetreeReadBudget = (name: string): DevicetreeReadBudget | undefined =>
  (Object.keys(DEVICETREE_READ_BUDGETS) as DevicetreeReadBudget[]).find(
    (budget) => budget === name,
  );

export class DevicetreeProvider implements DevicetreePort {
  readonly identity = DEVICETREE_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(this.#resources, DEVICETREE_PROVIDER, OPERATION);
  }

  inspect(input: InspectDevicetreeInput, options?: ExecutionOptions) {
    const signal = options?.signal;
    return inspectScopedBufferedArtifact(
      this.#resources,
      input,
      options,
      async (bytes, artifact) => {
        assertArtifactReadActive(signal);
        const steps = parseDevicetreeSteps(bytes, artifact, input);
        try {
          for (;;) {
            const step = steps.next();
            if (signal !== undefined) await yieldArtifactRead(signal);
            if (step.done) return step.value.report;
          }
        } finally {
          steps.return(undefined as never);
        }
      },
      devicetreeFailure,
    );
  }
}

const devicetreeFailure = (
  cause: unknown,
  input: InspectDevicetreeInput,
  snapshot?: StableArtifactSnapshot,
) => {
  return projectOfflineArtifactFailure(
    cause,
    {
      operation: OPERATION,
      providerId: DEVICETREE_PROVIDER.id,
      path: input.path,
      description: "devicetree blob",
      fallbackMessage: "devicetree inspection failed.",
      fileSize: (failure) =>
        parameterFileSizeConstraint(
          OPERATION,
          failure.message,
          devicetreeReadBudgetLimit("max_file_bytes", input.max_file_bytes),
          failure.observedBytes,
          { cause: failure },
        ),
      recognise: (failure) => {
        if (isParseLimit(failure, DEVICETREE_FORMAT)) {
          const { name, maximum } = failure.failure.limit;
          const parameter = devicetreeReadBudget(name);
          if (parameter !== undefined)
            return parseLimitConstraint(
              OPERATION,
              parameter === "max_decoded_bytes" ? "memory" : "capacity",
              failure,
              {
                retryable: false,
                limit: devicetreeReadBudgetLimit(parameter, maximum),
              },
            );
        }
        return undefined;
      },
    },
    snapshot,
  );
};
