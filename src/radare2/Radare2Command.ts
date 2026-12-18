import { absoluteCallerPath } from "../filesystem/callerPath.js";
import type {
  Radare2InspectInput,
  Radare2Input,
} from "../domain/reverseEngineering.js";

export const RADARE2_PROVIDER_IDENTITY = {
  id: "radare2",
  name: "Radare2",
  version: null,
} as const;

export const RADARE2_COMMAND_REPAIR = {
  provider: "radare2",
  setting: "REA_R2_COMMAND",
  remediationAction:
    "Set REA_R2_COMMAND to an installed executable radare2 command, or make that command available on PATH. Check execute permission on the command and search permission on its parent directories before retrying.",
} as const;

const radare2OneShot = (command: string, path: string): readonly string[] => [
  "-N",
  "-q",
  "-e",
  "scr.color=0",
  "-e",
  "scr.utf8=0",
  "-c",
  command,
  absoluteCallerPath(path),
];

export const radare2Command = (input: Radare2Input): readonly string[] =>
  radare2OneShot(input.command, input.path);

const RADARE2_INSPECT_COMMANDS: Readonly<
  Record<Radare2InspectInput["operation"], string>
> = {
  file_info: "ij",
  sections: "iSj",
  segments: "iSSj",
  symbols: "isj",
  imports: "iij",
  exports: "iEj",
  relocations: "irj",
  strings: "izj",
  classes: "icj",
  libraries: "ilj",
  entrypoints: "iej",
  hashes: "itj",
};

export const radare2InspectCommand = (
  input: Radare2InspectInput,
): readonly string[] =>
  radare2OneShot(RADARE2_INSPECT_COMMANDS[input.operation], input.path);

const PLUGIN_INPUT_LIMITATION =
  "Radare2 commands and retained plugins may read files or access network resources outside the selected artifact; those external inputs are not bound to Evidence.";

export const radare2InspectLimitations = (
  _input: Radare2InspectInput,
): readonly string[] => [PLUGIN_INPUT_LIMITATION];

export const radare2CommandLimitations = (
  _input: Radare2Input,
): readonly string[] => [PLUGIN_INPUT_LIMITATION];
