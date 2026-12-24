import type { Rasm2Input } from "../domain/reverseEngineering.js";
import { createSuiteCommand } from "./SuiteCommand.js";

const suite = createSuiteCommand({
  providerId: "rasm2",
  providerName: "Rasm2",
  defaultCommand: "rasm2",
});

export const RASM2_PROVIDER_IDENTITY = suite.identity;
export const RASM2_COMMAND_REPAIR = suite.repair;

export const rasm2Command = (input: Rasm2Input): readonly string[] => {
  const arguments_: string[] = [];
  if (input.arch !== undefined) arguments_.push("-a", input.arch);
  if (input.bits !== undefined) arguments_.push("-b", String(input.bits));
  if (input.cpu !== undefined) arguments_.push("-c", input.cpu);
  if (input.endian === "big") arguments_.push("-e");
  if (input.syntax !== undefined) arguments_.push("-S", input.syntax);
  if (input.address !== undefined) arguments_.push("-s", input.address);
  if (input.operation === "disassemble") arguments_.push("-d");
  arguments_.push(input.input);
  return arguments_;
};

export const rasm2CommandLimitations = (
  _input: Rasm2Input,
): readonly string[] => [
  "rasm2 output depends on the installed architecture plugins; REA does not confirm that the selected plugin decodes or assembles as intended.",
];
