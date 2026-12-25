import { absoluteCallerPath } from "../filesystem/callerPath.js";
import type { Rahash2Input } from "../domain/reverseEngineering.js";
import { byteToHex } from "../kernel/byteToHex.js";
import { createSuiteCommand } from "./SuiteCommand.js";

const suite = createSuiteCommand({
  providerId: "rahash2",
  providerName: "Rahash2",
  defaultCommand: "rahash2",
});

export const RAHASH2_PROVIDER_IDENTITY = suite.identity;
export const RAHASH2_COMMAND_REPAIR = suite.repair;

const literalStringHashInput = (value: string): string =>
  Array.from(
    Buffer.from(value, "utf8"),
    (byte) => `\\x${byteToHex(byte)}`,
  ).join("");

export const rahash2Command = (input: Rahash2Input): readonly string[] => {
  const arguments_: string[] = [
    "-j",
    "-a",
    (input.algorithms ?? ["sha256"]).join(","),
  ];
  if (input.operation === "block_hash")
    arguments_.push("-b", String(input.block_size), "-B");
  if (input.operation === "string_hash")
    arguments_.push("-s", literalStringHashInput(input.input ?? ""));
  else arguments_.push(absoluteCallerPath(input.path ?? ""));
  return arguments_;
};

export const rahash2CommandLimitations = (
  _input: Rahash2Input,
): readonly string[] => [
  "rahash2 algorithm names, availability, and output encoding follow the installed tool; raw output remains authoritative.",
];
