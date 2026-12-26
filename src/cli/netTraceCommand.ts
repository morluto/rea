import type { Logger } from "pino";

import { NETTRACE_TOOL_CONTRACTS } from "../contracts/netTraceToolContracts.js";
import {
  NETTRACE_OPERATION as operation,
  NETTRACE_PROVIDER,
} from "../domain/netTrace/netTrace.js";
import { contractNamed, pathWithEvidence } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import {
  deliverWithService,
  createArtifactInspectionService,
} from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

export const registerNetTraceCommand = (
  cli: CliInstance,
  logger: Logger,
): void =>
  registerContractCommand(
    cli,
    logger,
    contractNamed(NETTRACE_TOOL_CONTRACTS, operation),
    {
      description:
        "Inspect the events of a saved .NET EventPipe trace (.nettrace) offline",
      ...pathWithEvidence,
      viewDelivery: { invalidJson: "view must be valid JSON" },
      fields: {
        path: { description: "Local .nettrace path" },
        format: {
          name: "traceFormat",
          description: "Input trace syntax: .NET EventPipe trace (nettrace)",
        },
      },
    },
    deliverWithService(createNetTraceService, NETTRACE_PROVIDER.id),
  );

const createNetTraceService = () =>
  createArtifactInspectionService(
    NETTRACE_PROVIDER,
    operation,
    async (input, resources, signal) => {
      const { inspectNetTraceEvidence } =
        await import("../application/netTrace/NetTraceService.js");
      return inspectNetTraceEvidence(input, resources, { signal });
    },
  );
