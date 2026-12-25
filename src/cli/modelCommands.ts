import type { Logger } from "pino";

import { createModelArtifactService } from "../composition/model.js";
import { INSPECT_MODEL_ARTIFACT_CONTRACT } from "../contracts/model/modelToolContracts.js";
import { pathWithEvidence } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverCompleteWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

export const registerModelCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerContractCommand(
    cli,
    logger,
    INSPECT_MODEL_ARTIFACT_CONTRACT,
    {
      description:
        "Inspect GGUF, safetensors, safetensors shard indexes, PyTorch checkpoint or pickle declarations without loading weights or unpickling",
      ...pathWithEvidence,
      viewDelivery: {
        invalidJson: "view must be a JSON model page selection",
        kind: "model-artifact",
      },
      fields: {
        path: { description: "Local model file, detected by content" },
        hash: {
          description:
            "header reads declarations only; full additionally streams all bytes for SHA-256 and checks GGUF padding",
        },
        view: {
          description:
            "JSON model page selection; requires --detail summary and --evidence_output",
        },
      },
    },
    deliverCompleteWithService(createModelArtifactService, "model-artifact"),
  );
};
