import type { Logger } from "pino";

import { createProtobufDescriptorsService } from "../composition/protobufDescriptors.js";
import { PROTOBUF_DESCRIPTOR_TOOL_CONTRACTS } from "../contracts/managed/protobufDescriptorToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

/** Recover protobuf descriptors from operator-selected assemblies through the same workflow as MCP. */
export const registerProtobufDescriptorCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(
      PROTOBUF_DESCRIPTOR_TOOL_CONTRACTS,
      "recover_protobuf_descriptors",
    ),
    {
      description:
        "Recover protobuf FileDescriptorProtos and a FileDescriptorSet from a managed assembly without loading it",
      positionals: ["path"],
      callerPaths: ["path"],
      evidenceDelivery: true,
      fields: { path: { description: "Local managed PE assembly" } },
    },
    deliverWithService(
      createProtobufDescriptorsService,
      "rea-protobuf-descriptors",
    ),
  );
};
