/** Caller-selected FLOSS command; FLOSS reports its version in each result. */
export const FLOSS_PROVIDER_IDENTITY = {
  id: "floss.command",
  name: "FLOSS command",
  version: null,
} as const;

/** The launch setting that selects the FLOSS executable. */
export const FLOSS_COMMAND_SETTING = "REA_FLOSS_COMMAND";

/** How a caller repairs a FLOSS command that cannot be started. */
export const FLOSS_COMMAND_REMEDIATION =
  "Install FLOSS 2.1 or later, then make the floss command available on PATH or set REA_FLOSS_COMMAND to its executable. REA does not install FLOSS. Other tools remain available.";
