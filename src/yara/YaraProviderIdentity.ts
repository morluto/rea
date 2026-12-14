import { posix, win32 } from "node:path";

import { toolSetupRemediation } from "../domain/toolSetupRemediation.js";
import type { YaraImplementation } from "../domain/yara/yaraMatches.js";

/**
 * The selected YARA command. Settings, the tool catalog and errors name this
 * provider; Evidence names the implementation that ran, by name, under the
 * same id. Versions are not observed.
 */
export const YARA_PROVIDER_IDENTITY = {
  id: "yara.command",
  name: "yara command",
  version: null,
} as const;

/** The Evidence provider of each implementation's scans. */
export const YARA_IMPLEMENTATION_IDENTITIES = {
  yara: YARA_PROVIDER_IDENTITY,
  "yara-x": {
    id: YARA_PROVIDER_IDENTITY.id,
    name: "YARA-X yr command",
    version: null,
  },
} as const satisfies Record<
  YaraImplementation,
  { readonly id: string; readonly name: string; readonly version: null }
>;

/** The launch setting that selects the yara executable. */
export const YARA_COMMAND_SETTING = "REA_YARA_COMMAND";

/**
 * Bare command names searched on PATH when REA_YARA_COMMAND is unset, in
 * order: YARA 4.x keeps precedence where both are installed.
 */
export const YARA_DEFAULT_COMMANDS = ["yara", "yr"] as const;

/**
 * Which implementation a command runs, from its file name: `yr` (`yr.exe`,
 * or any PATHEXT extension, on Windows) is YARA-X and every other name is
 * YARA 4.x. The two take different arguments and write different output, so
 * a command misnamed for its implementation fails on its usage or output
 * rather than reporting matches.
 */
export const yaraImplementationOf = (
  command: string,
  platform: NodeJS.Platform,
): YaraImplementation => {
  if (platform !== "win32")
    return posix.basename(command) === "yr" ? "yara-x" : "yara";
  const { name } = win32.parse(command);
  return name.toLowerCase() === "yr" ? "yara-x" : "yara";
};

/** How a caller repairs a yara command that cannot be started. */
export const YARA_COMMAND_REMEDIATION = toolSetupRemediation(
  "yara",
  "Install YARA-X (on macOS with Homebrew: brew install yara-x) or YARA 4.x, then make its yr or yara command available on PATH, or set REA_YARA_COMMAND to the executable; an executable named yr runs as YARA-X. REA does not install YARA or download rules. Other tools remain available.",
);
