import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { reaCacheDirectory } from "../filesystem/cacheDirectory.js";
import { appendCallerPath } from "../filesystem/callerPath.js";
import { PRODUCT_IDENTITY } from "../identity.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { windowsPathCandidates } from "../process/executableSearch.js";
import { BUILD_COMPUTER_SETTINGS } from "../domain/desktop/buildComputerSettings.js";
import { resolveProgram } from "./ProgramLookup.js";

export type BuildComputerSetting = (typeof BUILD_COMPUTER_SETTINGS)[number];

export const buildComputerArchiveDirectory = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): string => reaCacheDirectory(environment, platform, "build-computer");

export const defaultBuildComputerArchive = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  directory = buildComputerArchiveDirectory(environment, platform),
): string =>
  appendCallerPath(
    directory,
    `rea-${PRODUCT_IDENTITY.packageVersion}.tar.xz`,
    platform,
  );

export const agentEnvReportedVersion = (stdout: string): string | undefined =>
  /^agent-env (\S+)\s*$/u.exec(stdout.trim())?.[1];

export const programOnPath = async (
  program: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): Promise<string | undefined> => {
  if (HOST_PLATFORM.platform === "win32") {
    const candidates = windowsPathCandidates(program, environment);
    if (!candidates.ok) return undefined;
    for (const candidate of candidates.value)
      if (!candidate.relativeEntry && (await isFile(candidate.path)))
        return candidate.path;
    return undefined;
  }
  const found = await resolveProgram(program, environment, process.cwd());
  return found === undefined || found.fromRelativeEntry
    ? undefined
    : found.path;
};

export const resolveBuildComputerProgram = (
  value: string | undefined,
  program: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): Promise<string | undefined> =>
  value === undefined || value === ""
    ? programOnPath(program, environment)
    : Promise.resolve(value);

const isFile = (path: string): Promise<boolean> =>
  stat(path).then(
    (entry) => entry.isFile(),
    () => false,
  );

export interface BuildComputerDefaults {
  readonly archiveDirectory?: string;
  readonly searchPath?: string;
}

export const resolveBuildComputerEnvironment = async (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  sources: BuildComputerDefaults = {},
): Promise<Readonly<NodeJS.ProcessEnv>> => {
  const defaults: Record<string, string> = {};
  const unset = (name: BuildComputerSetting) =>
    environment[name] === undefined || environment[name] === "";
  const search = { PATH: sources.searchPath ?? environment.PATH };
  const agentEnv = unset("REA_AGENT_ENV_COMMAND")
    ? await resolveBuildComputerProgram(
        environment.REA_AGENT_ENV_COMMAND,
        "agent-env",
        search,
      )
    : undefined;
  if (agentEnv !== undefined) defaults.REA_AGENT_ENV_COMMAND = agentEnv;
  const docker = unset("REA_DOCKER_COMMAND")
    ? await resolveBuildComputerProgram(
        environment.REA_DOCKER_COMMAND,
        "docker",
        search,
      )
    : undefined;
  if (docker !== undefined) defaults.REA_DOCKER_COMMAND = docker;
  const archive = defaultBuildComputerArchive(
    environment,
    platform,
    sources.archiveDirectory,
  );
  if (
    unset("REA_BUILD_COMPUTER_REA_ARCHIVE") &&
    isAbsolute(archive) &&
    (await isFile(archive))
  )
    defaults.REA_BUILD_COMPUTER_REA_ARCHIVE = archive;
  return Object.keys(defaults).length === 0
    ? environment
    : { ...environment, ...defaults };
};
