import { toolSetupRemediation } from "../domain/toolSetupRemediation.js";

export const RIZIN_PROVIDER_IDENTITY = {
  id: "rizin",
  name: "Rizin",
  version: null,
} as const;

export const RIZIN_COMMAND_REPAIR = {
  provider: "rizin",
  setting: "REA_RIZIN_COMMAND",
  remediationAction: toolSetupRemediation(
    "rizin",
    "Set REA_RIZIN_COMMAND to an installed executable Rizin command, or make that command available on PATH. Check execute permission on the command and search permission on its parent directories before retrying.",
  ),
} as const;
