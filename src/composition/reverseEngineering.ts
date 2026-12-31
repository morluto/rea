import { posix, resolve, win32 } from "node:path";

import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { DEFAULT_POSIX_SEARCH_PATH } from "../process/executableSearch.js";
import {
  isWindowsPathLike,
  resolveProviderExecutable,
} from "../process/resolveWindowsProviderExecutable.js";
import {
  R2_COMMAND_SETTING,
  suiteExecutableFrom,
} from "../radare2/SuiteCommand.js";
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
  radare2Command,
  radare2CommandLimitations,
  radare2InspectCommand,
  radare2InspectLimitations,
  RADARE2_COMMAND_REPAIR,
  RADARE2_PROVIDER_IDENTITY,
} from "../radare2/Radare2Command.js";
import {
  radiff2Command,
  RADIFF2_COMMAND_REPAIR,
  RADIFF2_PROVIDER_IDENTITY,
} from "../radare2/Radiff2Command.js";
import {
  RABIN2_COMMAND_REPAIR,
  RABIN2_PROVIDER_IDENTITY,
  RABIN2_VERSION_PROBE,
  rabin2Command,
  rabin2CommandLimitations,
} from "../radare2/Rabin2Command.js";
import {
  rasm2Command,
  rasm2CommandLimitations,
  RASM2_COMMAND_REPAIR,
  RASM2_PROVIDER_IDENTITY,
} from "../radare2/Rasm2Command.js";
import {
  rafind2Command,
  rafind2CommandLimitations,
  rafind2CommandRejection,
  RAFIND2_COMMAND_REPAIR,
  RAFIND2_MAGIC_DEPENDENCY_PROBE,
  RAFIND2_PROVIDER_IDENTITY,
} from "../radare2/Rafind2Command.js";
import {
  rahash2Command,
  rahash2CommandLimitations,
  RAHASH2_COMMAND_REPAIR,
  RAHASH2_PROVIDER_IDENTITY,
} from "../radare2/Rahash2Command.js";
import {
  rasign2Command,
  rasign2CommandLimitations,
  rasign2CommandRejection,
  RASIGN2_COMMAND_REPAIR,
  RASIGN2_PROVIDER_IDENTITY,
} from "../radare2/Rasign2Command.js";
import { resolveWindowsProviderExecutable } from "./resolveWindowsProviderExecutable.js";
import { createRadare2FunctionAnalysis } from "./radare2FunctionAnalysis.js";
import {
  rizinCommand,
  rizinCommandLimitations,
  RIZIN_VERSION_PROBE,
  rizinCommandRejection,
} from "../rizin/RizinCommand.js";
import {
  RIZIN_COMMAND_REPAIR,
  RIZIN_PROVIDER_IDENTITY,
} from "../rizin/RizinProviderIdentity.js";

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
  radare2: (input) =>
    selectCommand(
      environment.REA_R2_COMMAND ?? "radare2",
      environment,
      platform,
      {
        arguments: radare2Command(input),
        limitations: radare2CommandLimitations(input),
        identity: RADARE2_PROVIDER_IDENTITY,
        repair: RADARE2_COMMAND_REPAIR,
      },
    ),
  radare2Inspect: (input) =>
    selectCommand(
      environment.REA_R2_COMMAND ?? "radare2",
      environment,
      platform,
      {
        arguments: radare2InspectCommand(input),
        limitations: radare2InspectLimitations(input),
        identity: RADARE2_PROVIDER_IDENTITY,
        repair: RADARE2_COMMAND_REPAIR,
      },
    ),
  radiff2: (input) =>
    selectSuiteCommand(environment, platform, "radiff2", {
      arguments: radiff2Command(input),
      identity: RADIFF2_PROVIDER_IDENTITY,
      repair: RADIFF2_COMMAND_REPAIR,
    }),
  rabin2: (input) =>
    selectSuiteCommand(environment, platform, "rabin2", {
      arguments: rabin2Command(input),
      limitations: rabin2CommandLimitations(input),
      identity: RABIN2_PROVIDER_IDENTITY,
      repair: RABIN2_COMMAND_REPAIR,
      ...(input.operation === "resources"
        ? { versionProbe: RABIN2_VERSION_PROBE }
        : {}),
    }),
  rasm2: (input) =>
    selectSuiteCommand(environment, platform, "rasm2", {
      arguments: rasm2Command(input),
      limitations: rasm2CommandLimitations(input),
      identity: RASM2_PROVIDER_IDENTITY,
      repair: RASM2_COMMAND_REPAIR,
    }),
  rafind2: (input) => {
    const magicPath =
      input.operation === "magic"
        ? magicSearchPath(environment, platform)
        : undefined;
    return selectSuiteCommand(environment, platform, "rafind2", {
      arguments: rafind2Command(input),
      limitations: rafind2CommandLimitations(input),
      rejection: rafind2CommandRejection,
      identity: RAFIND2_PROVIDER_IDENTITY,
      repair: RAFIND2_COMMAND_REPAIR,
      ...(input.operation === "magic"
        ? {
            dependencyProbe: RAFIND2_MAGIC_DEPENDENCY_PROBE,
            ...(magicPath === undefined
              ? {}
              : { environmentOverrides: { PATH: magicPath } }),
          }
        : {}),
    });
  },
  rahash2: (input) =>
    selectSuiteCommand(environment, platform, "rahash2", {
      arguments: rahash2Command(input),
      limitations: rahash2CommandLimitations(input),
      identity: RAHASH2_PROVIDER_IDENTITY,
      repair: RAHASH2_COMMAND_REPAIR,
    }),
  rasign2: (input) =>
    selectSuiteCommand(environment, platform, "rasign2", {
      arguments: rasign2Command(input),
      limitations: rasign2CommandLimitations(input),
      ...(input.operation === "inspect_flirt"
        ? {
            rejection: rasign2CommandRejection,
          }
        : {}),
      identity: RASIGN2_PROVIDER_IDENTITY,
      repair: RASIGN2_COMMAND_REPAIR,
    }),
});

export const magicSearchPath = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): string | undefined => {
  const existing = environmentPath(environment);
  const selected = environment[R2_COMMAND_SETTING];
  const derived =
    platform === "win32"
      ? selected !== undefined && isWindowsPathLike(selected)
        ? win32.dirname(selected)
        : undefined
      : selected !== undefined &&
          (posix.isAbsolute(selected) || selected.includes("/"))
        ? posix.dirname(selected)
        : undefined;
  const first =
    derived !== undefined
      ? (platform === "win32" ? win32 : posix).isAbsolute(derived)
        ? derived
        : resolve(process.cwd(), derived)
      : undefined;
  if (platform === "win32") {
    const entries = existing
      .split(";")
      .filter((entry) => entry !== "" && win32.isAbsolute(entry));
    const list = first === undefined ? entries : [first, ...entries];
    return list.length === 0
      ? windowsRestrictedPath(environment)
      : list.join(";");
  }
  const entries = existing
    .split(":")
    .filter((entry) => entry !== "" && posix.isAbsolute(entry));
  const list = first === undefined ? entries : [first, ...entries];
  return list.length === 0 ? DEFAULT_POSIX_SEARCH_PATH : list.join(":");
};

const windowsRestrictedPath = (
  environment: Readonly<NodeJS.ProcessEnv>,
): string =>
  win32.join(
    environment.SystemRoot ?? environment.windir ?? "C:\\Windows",
    "System32",
  );
const environmentPath = (environment: Readonly<NodeJS.ProcessEnv>): string =>
  environment.PATH ?? environment.Path ?? "";

const selectSuiteCommand = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  tool: string,
  profile: Omit<ReverseEngineeringProviderCommand, "executable">,
): ReverseEngineeringCommandSelection =>
  selectCommand(
    suiteExecutableFrom(environment, platform, tool),
    environment,
    platform,
    profile,
  );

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
    functionAnalysis:
      options.functionAnalysis ??
      createRadare2FunctionAnalysis(environmentSnapshot),
  });
};
