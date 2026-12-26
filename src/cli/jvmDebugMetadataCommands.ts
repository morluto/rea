import type { Logger } from "pino";
import { createJvmDebugMetadataService } from "../composition/jvmDebugMetadata.js";
import { JVM_DEBUG_METADATA_TOOL_CONTRACTS } from "../contracts/java/jvmDebugMetadataToolContracts.js";
import {
  JVM_DEBUG_METADATA_OPERATION,
  JVM_DEBUG_METADATA_PROVIDER,
} from "../domain/java/jvmDebugMetadataReport.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { inspectWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

export const registerJvmDebugMetadataCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(
      JVM_DEBUG_METADATA_TOOL_CONTRACTS,
      JVM_DEBUG_METADATA_OPERATION,
    ),
    {
      description:
        "Read compiler-emitted debug tables from a JVM class or selected JAR member",
      positionals: ["path"],
      callerPaths: ["path"],
      jsonText: ["jar_class"],
      fields: {
        path: { description: "Local JVM class or JAR file" },
        method_limit: { description: "Maximum matching methods per page" },
        row_limit: { description: "Maximum rows per method debug table" },
        extension_limit: {
          description: "Maximum SourceDebugExtension bytes per page",
        },
      },
    },
    inspectWithService(
      createJvmDebugMetadataService,
      JVM_DEBUG_METADATA_PROVIDER.id,
    ),
  );
};
