import { toolSetupRemediation } from "../domain/toolSetupRemediation.js";

export const CAPA_PROVIDER_IDENTITY = {
  id: "capa.command",
  name: "capa command",
  version: null,
} as const;

export const CAPA_COMMAND_SETTING = "REA_CAPA_COMMAND";

export const CAPA_COMMAND_REMEDIATION = toolSetupRemediation(
  "capa",
  "Install capa 7 or later (the standalone release includes its rules), then make the capa command available on PATH or set REA_CAPA_COMMAND to its executable. REA does not install capa or download rules. Other tools remain available.",
);

export const CAPA_RULES_REMEDIATION = toolSetupRemediation(
  "capa",
  "Pass rules_path to a local capa rules directory, or install the standalone capa release, which includes its rules. Then retry.",
);
