import type { Logger } from "pino";

import { WASM_COMPONENT_TOOL_CONTRACTS } from "../contracts/wasm/wasmComponentToolContracts.js";
import { contractNamed, evidencePath } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

export const registerWasmComponentCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(WASM_COMPONENT_TOOL_CONTRACTS, "inspect_wasm_component"),
    evidencePath(
      "Decode an explicit local WebAssembly component without executing it",
      "Local WebAssembly component",
    ),
    deliverWithService(
      async () =>
        (
          await import("../composition/wasmComponent.js")
        ).createWasmComponentService(),
      "wasm-component-binary",
    ),
  );
};
