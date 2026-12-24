import { absoluteCallerPath } from "../filesystem/callerPath.js";
import type { CommandRejection } from "../domain/commandObservation.js";
import type { Rasign2Input } from "../domain/reverseEngineering.js";
import { createSuiteCommand } from "./SuiteCommand.js";

const suite = createSuiteCommand({
  providerId: "rasign2",
  providerName: "Rasign2",
  defaultCommand: "rasign2",
});

export const RASIGN2_PROVIDER_IDENTITY = suite.identity;
export const RASIGN2_COMMAND_REPAIR = suite.repair;

export const rasign2Command = (input: Rasign2Input): readonly string[] =>
  input.operation === "inspect_flirt"
    ? ["-f", absoluteCallerPath(input.path)]
    : ["-j", absoluteCallerPath(input.path)];

export const rasign2CommandRejection = (
  stderr: string,
): CommandRejection | undefined => {
  const lines = stderr.split(/\r?\n/u);
  const firstError = lines.find((line) => line.startsWith("ERROR:"));
  for (const text of lines) {
    if (text.startsWith("ERROR: Can't slurp "))
      return {
        refusal: {
          reason: "open_failure",
          command: null,
          line: text,
        },
        limitation:
          "Rasign2 could not open the selected signature file (ERROR line on stderr, recorded in refusal), so it parsed nothing and an empty result is not an empty listing. The file may have moved or been removed after admission; select a readable file and run it again.",
      };
    if (text.includes("We encountered a problem while parsing the file"))
      return {
        refusal: {
          reason: "parse_failure",
          command: null,
          line: firstError ?? text,
        },
        limitation:
          "Rasign2 could not parse the selected file as a FLIRT signature database (ERROR lines on stderr, recorded in refusal), so it produced no signatures and an empty result is not an empty listing. Select a signature file rasign2 can parse and run it again.",
      };
  }
  return undefined;
};
export const rasign2CommandLimitations = (
  _input: Rasign2Input,
): readonly string[] => [
  "rasign2 signature fields, hashes, and analysis depth are tool-version-specific; raw output remains authoritative and REA never writes a signature database.",
];
