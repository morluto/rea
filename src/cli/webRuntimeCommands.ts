import type { CliInstance } from "./types.js";
import type { Logger } from "pino";

import { createWebRuntimeService } from "../composition/webRuntime.js";
import { WEB_RUNTIME_TOOL_CONTRACTS } from "../contracts/webRuntimeToolContracts.js";
import { browserTargetProjection } from "./browserContractCommands.js";
import { deliverCliAnalysisEvidence } from "./analysisEvidenceDelivery.js";
import { cliProgressReporter } from "./cliProgress.js";
import { contractNamed } from "./contractCliDescription.js";
import {
  admittedContractInput,
  registerContractCommand,
} from "./contractCommand.js";
import { finishAnalysisCommand } from "./finishAnalysisCommand.js";
import { projectCliAnalysisResult } from "./projectCliAnalysisResult.js";

const targetFields = {
  ...browserTargetProjection.fields,
  cdp_endpoint: {
    name: "endpoint",
    description: "Existing loopback browser CDP endpoint",
  },
  target_id: {
    description: "Selected page target ID from list-browser-targets",
  },
} as const;

/** Register public equivalents of the two modular website runtime tools. */
export const registerWebRuntimeCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(WEB_RUNTIME_TOOL_CONTRACTS, "observe_web_execution"),
    {
      description:
        "Observe precise page execution; resets counters and temporarily disables optimization",
      positionals: browserTargetProjection.positionals,
      fields: {
        ...targetFields,
        observation_ms: { description: "Observation duration in milliseconds" },
      },
      evidenceDelivery: true,
    },
    async (_input, context) => {
      const { operation, signal, delivery } = context;
      const service = createWebRuntimeService();
      return deliverCliAnalysisEvidence({
        ...delivery!,
        run: async () => {
          const admitted = admittedContractInput(context);
          if (!admitted.ok) return admitted;
          // Delivery fields select the reply; the observation takes the rest.
          const { detail: _detail, ...input } = admitted.value;
          return service.observe(input, {
            signal,
            progress: cliProgressReporter,
          });
        },
        service: {
          close: async () => {
            await service.provider.close?.();
          },
        },
        providerId: service.provider.identity().id,
        operation,
        signal,
      });
    },
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(WEB_RUNTIME_TOOL_CONTRACTS, "inspect_web_event_listeners"),
    {
      description:
        "Inspect native listener source locations on the first main-document CSS match",
      positionals: [...browserTargetProjection.positionals, "selector"],
      fields: {
        ...targetFields,
        selector: {
          description:
            "Native CSS selector; inspect the first main-document match",
        },
      },
    },
    async (_input, context) => {
      const { operation, signal } = context;
      const service = createWebRuntimeService();
      return finishAnalysisCommand(
        () => {
          const admitted = admittedContractInput(context);
          return admitted.ok
            ? service.inspect(admitted.value, { signal })
            : Promise.resolve(admitted);
        },
        {
          close: async () => {
            await service.provider.close?.();
          },
        },
        service.provider.identity().id,
        operation,
        signal,
      ).then(projectCliAnalysisResult);
    },
  );
};
