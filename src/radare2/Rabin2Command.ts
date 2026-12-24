import { absoluteCallerPath } from "../filesystem/callerPath.js";
import type {
  ProviderToolIdentification,
  ProviderVersionProbe,
  Rabin2Input,
} from "../domain/reverseEngineering.js";
import { createSuiteCommand } from "./SuiteCommand.js";

const suite = createSuiteCommand({
  providerId: "rabin2",
  providerName: "Rabin2",
  defaultCommand: "rabin2",
});

export const RABIN2_PROVIDER_IDENTITY = suite.identity;
export const RABIN2_COMMAND_REPAIR = suite.repair;

const RABIN2_OPERATION_ARGUMENTS: Readonly<
  Record<Rabin2Input["operation"], readonly string[]>
> = {
  file_info: ["-Ij"],
  headers: ["-Hj"],
  sections: ["-Sj"],
  segments: ["-SSj"],
  symbols: ["-sj"],
  imports: ["-ij"],
  exports: ["-Ej"],
  relocations: ["-Rj"],
  strings: ["-zj"],
  classes: ["-cj"],
  libraries: ["-lj"],
  entrypoints: ["-ej"],
  resources: ["-uj"],
  sub_binaries: ["-Aj"],
  version_info: ["-Vj"],
  all: ["-gj"],
};

export const rabin2Command = (input: Rabin2Input): readonly string[] => [
  ...RABIN2_OPERATION_ARGUMENTS[input.operation],
  absoluteCallerPath(input.path),
];

export const rabin2CommandLimitations = (
  _input: Rabin2Input,
): readonly string[] => [
  "rabin2 output fields are tool-version-specific; the raw output remains authoritative and REA does not normalize it into a version-independent schema.",
];

const RESOURCES_U_RELEASE = { major: 6, minor: 2 } as const;

export const RABIN2_VERSION_PATTERN = /^rabin2 (\d+)\.(\d+)\.(\d+)(?:\s|$)/u;

export const identifyRabin2 = (
  banner: string,
  commandArguments: readonly string[],
): ProviderToolIdentification | undefined => {
  const match = RABIN2_VERSION_PATTERN.exec(banner);
  if (match === null) return undefined;
  const version = `${match[1]}.${match[2]}.${match[3]}`;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  const listsResourcesWithLowerU =
    major > RESOURCES_U_RELEASE.major ||
    (major === RESOURCES_U_RELEASE.major && minor >= RESOURCES_U_RELEASE.minor);
  const flag = listsResourcesWithLowerU ? "-uj" : "-Uj";
  const isResourcesRequest =
    commandArguments[0] === "-uj" || commandArguments[0] === "-Uj";
  return {
    identity: { ...RABIN2_PROVIDER_IDENTITY, version },
    limitations: isResourcesRequest
      ? [
          `rabin2 ${version} lists resources with ${flag}; REA selected that flag from the executable's -v banner.`,
        ]
      : [],
    arguments: isResourcesRequest
      ? [flag, ...commandArguments.slice(1)]
      : commandArguments,
  };
};

export const RABIN2_VERSION_PROBE: ProviderVersionProbe = {
  arguments: ["-v"],
  identify: identifyRabin2,
  assumedIdentity:
    "No -v banner identified the rabin2 that REA_R2_COMMAND selected; its version is assumed.",
  requiresIdentification: (commandArguments) =>
    commandArguments[0] === "-uj"
      ? {
          reason:
            "rabin2 lists resources with -u only from 6.2.0; an earlier release reads -u as unfiltered output.",
          userMessage:
            "REA did not run the rabin2 resources request: it could not read a radare2 version from the banner the selected rabin2 printed, and the resources flag depends on that version.",
          remediationAction:
            "Point REA_R2_COMMAND at a radare2 installation whose rabin2 -v banner names a release, then retry.",
        }
      : undefined,
};
