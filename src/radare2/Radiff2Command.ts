import { absoluteCallerPath } from "../filesystem/callerPath.js";
import type { Radiff2Input } from "../domain/reverseEngineering.js";
import { createSuiteCommand } from "./SuiteCommand.js";

const suite = createSuiteCommand({
  providerId: "radiff2",
  providerName: "radiff2",
  defaultCommand: "radiff2",
});

export const RADIFF2_PROVIDER_IDENTITY = suite.identity;
export const RADIFF2_COMMAND_REPAIR = suite.repair;

export const radiff2Command = (input: Radiff2Input): readonly string[] => [
  ...(input.operation === "functions" ? ["-Cj"] : []),
  "-A",
  absoluteCallerPath(input.path_a),
  absoluteCallerPath(input.path_b),
];
