import type {
  CommandRefusal,
  CommandRejection,
} from "../domain/commandObservation.js";
import type {
  ProviderToolIdentification,
  ProviderVersionProbe,
  RizinInput,
} from "../domain/reverseEngineering.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { RIZIN_PROVIDER_IDENTITY } from "./RizinProviderIdentity.js";

const VERSION_BANNER =
  /^(?<tool>[A-Za-z][\w.+-]*) (?<version>\d[\w.+-]*)(?: [^\s@]+)* @ [A-Za-z0-9]+-[A-Za-z0-9]+[-_]\d+(?:, .*)?$/u;

export const identifyRizinTool = (
  banner: string,
): ProviderToolIdentification | undefined => {
  const match = VERSION_BANNER.exec(banner);
  const tool = match?.groups?.tool;
  const version = match?.groups?.version;
  if (tool === undefined || version === undefined) return undefined;
  if (tool === "rizin")
    return {
      identity: { ...RIZIN_PROVIDER_IDENTITY, version },
      limitations: [],
    };
  return {
    identity: { id: RIZIN_PROVIDER_IDENTITY.id, name: tool, version },
    limitations: [
      `REA_RIZIN_COMMAND selected ${tool} ${version}, not Rizin. REA ran it with Rizin's arguments; the output follows ${tool}'s command semantics, which REA has not verified.`,
    ],
  };
};

export const RIZIN_VERSION_PROBE: ProviderVersionProbe = {
  arguments: ["-v"],
  identify: identifyRizinTool,
  assumedIdentity:
    "No -v banner identified the tool that REA_RIZIN_COMMAND selected; the provider name Rizin is assumed from that setting, not observed.",
};

export const rizinCommand = (input: RizinInput): readonly string[] => [
  "-N",
  "-q",
  "-e",
  "scr.color=0",
  ...(input.asm_arch === undefined ? [] : ["-a", input.asm_arch]),
  ...(input.asm_bits === undefined ? [] : ["-b", String(input.asm_bits)]),
  ...(input.asm_cpu === undefined ? [] : ["-e", `asm.cpu=${input.asm_cpu}`]),
  ...(input.base_address === undefined ? [] : ["-n", "-m", input.base_address]),
  "-c",
  input.command,
  absoluteCallerPath(input.path),
];

export const rizinCommandLimitations = (
  input: RizinInput,
): readonly string[] => [
  "Rizin commands and retained plugins may read files or access network resources outside the selected artifact; those external inputs are not bound to Evidence.",
  "completion_status covers process completion and Rizin shell refusals only. A statement that ran can still fail while Rizin returns exit_code 0, so inspect stderr before treating an empty response as absence.",
  ...(input.asm_arch === undefined &&
  input.asm_bits === undefined &&
  input.asm_cpu === undefined
    ? []
    : [
        "REA does not confirm that Rizin applied the selected asm_* values. Rizin uses another arch or bits value when it cannot apply one, at most reporting it on stderr, and e asm.cpu echoes any value, so compare it with e asm.cpu=?.",
      ]),
  ...(input.base_address === undefined
    ? []
    : [
        "With base_address, REA passed -n and -m so that Rizin maps file offset 0 at that address as a raw image; REA does not confirm the map, which oml shows. -n skips Rizin's format loaders, so expect no sections, symbols or entry point, and arch, bits and byte order stay at Rizin's defaults unless the call selects them.",
      ]),
];

const RIZIN_SHELL_REFUSALS: readonly {
  readonly line: RegExp;
  readonly reason: CommandRefusal["reason"];
  readonly command?: 1;
  readonly refused: (command: string | null) => string;
}[] = [
  {
    line: /^ERROR: Command '(.*)' does not exist\.$/u,
    reason: "unknown_command",
    command: 1,
    refused: (command) => `the unknown command ${JSON.stringify(command)}`,
  },
  {
    line: /^ERROR: Wrong number of arguments passed to `(.*)`, see its help with `.*\?`$/u,
    reason: "wrong_argument_count",
    command: 1,
    refused: (command) =>
      `a wrong argument count for ${JSON.stringify(command)}`,
  },
  {
    line: /^ERROR: core: Error while executing command: /u,
    reason: "invalid_statement",
    refused: () => "an invalid statement",
  },
  {
    line: /^ERROR: core: Error while parsing command: /u,
    reason: "parse_failure",
    refused: () => "input that failed to parse",
  },
];

export const rizinCommandRejection = (
  stderr: string,
): CommandRejection | undefined => {
  for (const text of stderr.split(/\r?\n/u))
    for (const { line, reason, command, refused } of RIZIN_SHELL_REFUSALS) {
      const match = line.exec(text);
      if (match === null) continue;
      const named = command === undefined ? null : (match[command] ?? null);
      return {
        refusal: { reason, command: named, line: text },
        limitation: `Rizin refused ${refused(named)} (ERROR line on stderr, recorded in refusal). It skips a refused statement and every later one, so stdout holds at most the output of earlier statements; empty stdout is not an empty result. Correct the statement, using <command>? for Rizin's help, and run it again.`,
      };
    }
  return undefined;
};
