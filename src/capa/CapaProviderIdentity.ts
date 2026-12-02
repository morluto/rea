/** Caller-selected capa command; capa reports its version in each result. */
export const CAPA_PROVIDER_IDENTITY = {
  id: "capa.command",
  name: "capa command",
  version: null,
} as const;

/** The launch setting that selects the capa executable. */
export const CAPA_COMMAND_SETTING = "REA_CAPA_COMMAND";

/** How a caller repairs a capa command that cannot be started. */
export const CAPA_COMMAND_REMEDIATION =
  "Install capa 7 or later (the standalone release includes its rules), then make the capa command available on PATH or set REA_CAPA_COMMAND to its executable. REA does not install capa or download rules. Other tools remain available.";
