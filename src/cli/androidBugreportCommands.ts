import type { Logger } from "pino";

import { createAndroidBugreportService } from "../composition/androidBugreport.js";
import { ANDROID_BUGREPORT_TOOL_CONTRACTS } from "../contracts/android/androidBugreportToolContracts.js";
import { contractNamed, evidencePath } from "./contractCliDescription.js";
import { registerContractCommand } from "./contractCommand.js";
import { deliverWithService } from "./contractCommandRunners.js";
import type { CliInstance } from "./types.js";

/** Inspect operator-selected Android bugreports through the same shared workflow as MCP. */
export const registerAndroidBugreportCommands = (
  cli: CliInstance,
  logger: Logger,
): void => {
  registerContractCommand(
    cli,
    logger,
    contractNamed(
      ANDROID_BUGREPORT_TOOL_CONTRACTS,
      "inspect_android_bugreport",
    ),
    evidencePath(
      "Index an Android bugreport ZIP: build header, dumpstate sections and service dumps, without a device",
      "Local Android bugreport ZIP",
    ),
    deliverWithService(createAndroidBugreportService, "rea-android-bugreport"),
  );
};
