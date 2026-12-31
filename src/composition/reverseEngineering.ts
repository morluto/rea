import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import type { ReverseEngineeringServiceRuntimeOptions } from "../application/reverse/ReverseEngineeringService.js";
import type {
  ReverseEngineeringCommandPort,
  ReverseEngineeringCommandSelection,
  ReverseEngineeringProviderCommand,
} from "../application/reverse/ReverseEngineeringCommandPort.js";
import { err, ok } from "../domain/result.js";
import { ReverseEngineeringService } from "../application/reverse/ReverseEngineeringService.js";
import {
  objdumpCommand,
  objdumpCommandLimitations,
} from "../objdump/ObjdumpCommand.js";
import {
  OBJDUMP_COMMAND_REPAIR,
  OBJDUMP_PROVIDER_IDENTITY,
} from "../objdump/ObjdumpProviderIdentity.js";
import {
  rizinCommand,
  rizinCommandLimitations,
  RIZIN_VERSION_PROBE,
  rizinCommandRejection,
} from "../rizin/RizinCommand.js";
import {
  buildRizinSuiteCommand,
  type RizinSuiteCommand,
} from "../rizin/suite/rizinSuiteCommands.js";
import {
  rizinSuiteExecutable,
  rizinSuiteRepair,
  rizinSuiteVersionProbe,
} from "../rizin/suite/rizinSuiteIdentity.js";
import type { RizinSuiteRequest } from "../domain/rizin/rizinSuite.js";
import {
  RIZIN_COMMAND_REPAIR,
  RIZIN_PROVIDER_IDENTITY,
} from "../rizin/RizinProviderIdentity.js";
import { resolveWindowsProviderExecutable } from "./resolveWindowsProviderExecutable.js";

export const createReverseEngineeringCommandPort = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): ReverseEngineeringCommandPort => ({
  objdump: (input) =>
    selectCommand(
      environment.REA_OBJDUMP_COMMAND ?? "objdump",
      environment,
      platform,
      {
        arguments: objdumpCommand(input),
        limitations: objdumpCommandLimitations(input),
        identity: OBJDUMP_PROVIDER_IDENTITY,
        repair: OBJDUMP_COMMAND_REPAIR,
        environmentOverrides: { DEBUGINFOD_URLS: "" },
      },
    ),
  rizin: (input) =>
    selectCommand(
      environment.REA_RIZIN_COMMAND ?? "rizin",
      environment,
      platform,
      {
        arguments: rizinCommand(input),
        limitations: rizinCommandLimitations(input),
        rejection: rizinCommandRejection,
        identity: RIZIN_PROVIDER_IDENTITY,
        repair: RIZIN_COMMAND_REPAIR,
        versionProbe: RIZIN_VERSION_PROBE,
      },
    ),
  rizinSuite: (input) => {
    const command: RizinSuiteCommand = buildRizinSuiteCommand(input);
    const tool = input.tool;
    const rizinExecutable = environment.REA_RIZIN_COMMAND ?? "rizin";
    return selectCommand(
      rizinSuiteExecutable(tool, rizinExecutable, platform),
      environment,
      platform,
      {
        arguments: command.arguments,
        limitations: [
          `${command.executable} output reflects files and environment reachable by that executable; external inputs are not bound to Evidence.`,
          ...(tool === "rz-run"
            ? [
                "rz-run executes the selected program, which may perform arbitrary side effects; Evidence covers only the captured output.",
              ]
            : []),
        ],
        identity: RIZIN_PROVIDER_IDENTITY,
        repair: rizinSuiteRepair(tool),
        ...(tool === "rizin" || tool === "rizin-function"
          ? { rejection: rizinCommandRejection }
          : {}),
        versionProbe: rizinSuiteVersionProbe(tool),
      },
    );
  },
});

const selectCommand = (
  command: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  profile: Omit<ReverseEngineeringProviderCommand, "executable">,
): ReverseEngineeringCommandSelection => {
  if (platform !== "win32") return ok({ ...profile, executable: command });
  const resolved = resolveWindowsProviderExecutable(command, environment);
  if (resolved.ok) return ok({ ...profile, executable: resolved.value });
  return err({
    identity: profile.identity,
    repair: profile.repair,
    command,
    reason:
      resolved.error.kind === "not_found"
        ? { kind: "not_found" }
        : { kind: "invalid_pathext", extension: resolved.error.extension },
  });
};

export const createReverseEngineeringService = (
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
  options: ReverseEngineeringServiceRuntimeOptions = {},
): ReverseEngineeringService => {
  const environmentSnapshot = { ...environment };
  return new ReverseEngineeringService({
    ...options,
    environment: environmentSnapshot,
    commands: createReverseEngineeringCommandPort(environmentSnapshot),
  });
};
