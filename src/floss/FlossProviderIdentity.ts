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
  "FLOSS (the FLARE Obfuscated String Solver) recovers obfuscated, stack, and decoded strings from Windows executables. Ask the person whether they want FLOSS 2.1 or later set up before installing anything. If they agree, install it and make the floss command available on PATH or set REA_FLOSS_COMMAND to its executable, then retry. REA does not install FLOSS. Other tools remain available.";
