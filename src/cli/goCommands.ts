import type { Logger } from "pino";

import { createGoBinaryService } from "../composition/go.js";
import { GO_TOOL_CONTRACTS } from "../contracts/go/goToolContracts.js";
import { contractNamed, pathWithEvidence } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";
import { UNIVERSAL_SLICE_ARCHITECTURE_FIELD } from "./universalSliceOption.js";

export const registerGoCommands = (cli: CliInstance, logger: Logger): void => {
  const contract = contractNamed(GO_TOOL_CONTRACTS, "inspect_go_binary");
  registerContractCommand(
    cli,
    logger,
    contract,
    {
      description:
        "Inspect Go build metadata, optional function entries and static string literals without target execution",
      ...pathWithEvidence,
      fields: {
        path: {
          description: "Local ELF, PE, thin Mach-O or universal Mach-O image",
        },
        architecture: UNIVERSAL_SLICE_ARCHITECTURE_FIELD,
        functions: {
          description:
            "Also read function names and entries from supported Go ELF executables",
        },
        include_string_literals: {
          description:
            "Also recover bounded inferred Go UTF-8 string literals from static (ptr, len) headers",
        },
      },
    },
    deliverWithService(createGoBinaryService, "go-build-info"),
  );
};
