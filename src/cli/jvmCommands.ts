import type { Logger } from "pino";
import type { RequestAnalysisPort } from "../ports/AnalysisProvider.js";
import type { JvmRequest } from "../domain/jvm/jvmAnalysis.js";
import { createJvmAnalysisService } from "../application/ProviderOperationServices.js";
import { createJvmAnalysisProvider } from "../composition/jvm.js";
import { JVM_TOOL_CONTRACTS } from "../contracts/jvm/jvmToolContracts.js";
import { contractNamed } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { PRODUCER_LIMITS_HELP } from "./producerLimitsOption.js";
import {
  analyzeWithService,
  bindProviderInspection,
  inspectProviderPath,
} from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

export const registerJvmCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<Record<string, string | undefined>>,
  provider: RequestAnalysisPort<JvmRequest> = createJvmAnalysisProvider(
    environment,
  ),
): void => {
  const run = bindProviderInspection(
    createJvmAnalysisService(provider),
    provider,
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(JVM_TOOL_CONTRACTS, "inspect_jvm_decompiler"),
    {
      description:
        "Inspect the selected local JVM decompiler command and version",
    },
    analyzeWithService(run("inspect_jvm_decompiler"), "vineflower"),
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(JVM_TOOL_CONTRACTS, "decompile_jvm_artifact"),
    {
      description:
        "Recover Java sources and a manifest in a new directory with Vineflower",
      positionals: ["path", "output_directory"],
      evidenceDelivery: true,
      jsonText: ["producer_limits"],
      fields: {
        producer_limits: { description: PRODUCER_LIMITS_HELP },
        classpath: {
          description: "Absolute dependency file path (repeatable)",
        },
        class_prefix: { name: "class-prefix" },
      },
    },
    inspectProviderPath(run("decompile_jvm_artifact"), "vineflower"),
  );
};
