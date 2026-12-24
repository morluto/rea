import { absoluteCallerPath } from "../filesystem/callerPath.js";
import type { CommandRejection } from "../domain/commandObservation.js";
import type { Rafind2Input } from "../domain/reverseEngineering.js";
import { createSuiteCommand } from "./SuiteCommand.js";

const suite = createSuiteCommand({
  providerId: "rafind2",
  providerName: "Rafind2",
  defaultCommand: "rafind2",
});

export const RAFIND2_PROVIDER_IDENTITY = suite.identity;
export const RAFIND2_COMMAND_REPAIR = suite.repair;

export const RAFIND2_MAGIC_DEPENDENCY_PROBE = {
  command: "r2",
  repair: {
    provider: "radare2",
    setting: "",
    remediationAction:
      "Install radare2, or make its r2 helper available on PATH; magic searches run that helper under the request's environment.",
  },
  helperBannerVersion: {
    pattern: /\brafind2\s+([0-9]+)\.([0-9]+)\.([0-9]+)/u,
    floor: { major: 6, minor: 2, patch: 6 },
  },
} as const;

const RAFIND2_OPERATION_FLAGS = {
  string: "-s",
  wide_string: "-S",
  regex: "-e",
  hex: "-x",
} as const;

export const rafind2Command = (input: Rafind2Input): readonly string[] => {
  const arguments_: string[] = ["-j"];
  if (input.operation === "magic") arguments_.push("-m");
  else {
    const flag = RAFIND2_OPERATION_FLAGS[input.operation];
    arguments_.push(flag, input.pattern ?? "");
  }
  if (input.from !== undefined) arguments_.push("-f", input.from);
  if (input.to !== undefined) arguments_.push("-t", input.to);
  if (input.alignment !== undefined)
    arguments_.push("-a", String(input.alignment));
  arguments_.push(absoluteCallerPath(input.path));
  return arguments_;
};

export const rafind2CommandRejection = (
  stderr: string,
): CommandRejection | undefined => {
  for (const text of stderr.split(/\r?\n/u)) {
    if (text.startsWith("ERROR: Cannot compile "))
      return {
        refusal: {
          reason: "invalid_pattern",
          command: null,
          line: text,
        },
        limitation:
          "Rafind2 could not compile the requested pattern (ERROR line on stderr, recorded in refusal), so it searched nothing and an empty result is not an empty search. Check the pattern syntax and run it again.",
      };
    if (text.startsWith("ERROR: Invalid keyword"))
      return {
        refusal: {
          reason: "invalid_pattern",
          command: null,
          line: text,
        },
        limitation:
          "Rafind2 rejected the requested keyword (ERROR line on stderr, recorded in refusal), so it searched nothing and an empty result is not an empty search. Check the keyword syntax and run it again.",
      };
    if (!text.startsWith("ERROR: Cannot open file ")) continue;
    return {
      refusal: {
        reason: "open_failure",
        command: null,
        line: text,
      },
      limitation:
        "Rafind2 could not open the selected target (ERROR line on stderr, recorded in refusal), so it searched nothing and an empty result is not an empty search. The file may have moved or been removed after admission; select a readable regular file and run it again.",
    };
  }
  return undefined;
};

export const rafind2CommandLimitations = (
  input: Rafind2Input,
): readonly string[] => [
  "rafind2 search semantics (keyword syntax, matching scope, and result fields) are tool-version-specific; raw output remains authoritative.",
  ...(input.operation === "regex"
    ? [
        "rafind2 matches regex patterns inside fixed read blocks and does not carry a partial match across a block boundary, so a match that straddles one can be missed and an empty result does not establish absence.",
      ]
    : []),
  ...(input.operation === "magic"
    ? [
        "rafind2's magic search resolves r2 through PATH; releases through at least 6.2.4 launch a separate r2 helper and ignore its exit status, so an empty result does not establish that the search completed (6.2.6 runs magic search in-process).",
      ]
    : []),
];
