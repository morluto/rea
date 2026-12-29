import { inject } from "vitest";

import { completeEvidenceCliArguments as completeArguments } from "../../../scripts/lib/complete-evidence.mjs";

export const completeEvidenceCliArguments = (
  arguments_: readonly string[],
  cwd?: string,
): Promise<readonly string[]> =>
  completeArguments(arguments_, cwd, inject("cliDetailCommands"));
