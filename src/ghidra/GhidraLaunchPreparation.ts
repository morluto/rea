import { realpath, stat } from "node:fs/promises";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { cancelledBy, carriedReason } from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  appendCallerPath,
  isQualifiedCallerPath,
} from "../filesystem/callerPath.js";
import {
  fileStatStamp,
  sameFileStatStamp,
  type FileStatStamp,
} from "../filesystem/FileStatStamp.js";
import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import type {
  GhidraJavaObservation,
  GhidraJavaProbeFailure,
  GhidraJavaProbeOptions,
} from "./GhidraJavaProbe.js";

const MAX_PREPARATION_ENTRIES = 8;

const isAborted = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true;

interface FileEntryStamp {
  readonly kind: "file";
  readonly realpath: string;
  readonly stamp: FileStatStamp;
  readonly executable?: boolean;
}

type EntryStamp =
  | { readonly kind: "missing" }
  | { readonly kind: "dir"; readonly stamp: FileStatStamp }
  | FileEntryStamp;

type StampList = readonly EntryStamp[];

interface CachedJavaObservation {
  readonly inputStamp: StampList;
  readonly homeStamp: StampList;
  readonly observation: GhidraJavaObservation;
}

interface GhidraJavaPreparationInput {
  readonly platform: NodeJS.Platform;
  readonly installDir: string;
  readonly applicationPropertiesPath: string;
  readonly command: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly probeOptions: GhidraJavaProbeOptions;
  readonly probe: () =>
    | Result<GhidraJavaObservation, GhidraJavaProbeFailure | AnalysisError>
    | Promise<
        Result<GhidraJavaObservation, GhidraJavaProbeFailure | AnalysisError>
      >;
}

export interface GhidraLaunchSupportEntry {
  readonly key: string;
  readonly value: string;
}

export interface GhidraLaunchSupportObservation {
  readonly envvars: readonly GhidraLaunchSupportEntry[];
  readonly envvarsStderr: string;
  readonly vmArguments: readonly string[];
  readonly vmargsStderr: string;
}

interface LaunchSupportStampPaths {
  readonly javaExecutable: string;
  readonly applicationProperties: string;
  readonly launchProperties: string;
  readonly launchSupportJar: string;
}

interface LaunchSupportCacheCandidate {
  readonly key: string;
  readonly generation: number;
  readonly stamp: StampList;
  readonly paths: LaunchSupportStampPaths;
}

interface LaunchSupportLookupInput {
  readonly platform: NodeJS.Platform;
  readonly installRoot: string;
  readonly supportRoot: string;
  readonly command: string;
  readonly javaHomeEnvironment?: string;
  readonly javaVmName?: string;
}

type LaunchSupportPreparedLookup =
  | {
      readonly hit: true;
      readonly observation: GhidraLaunchSupportObservation;
    }
  | { readonly hit: false; readonly candidate?: LaunchSupportCacheCandidate };

interface CachedLaunchSupportObservation {
  readonly stamp: StampList;
  readonly observation: GhidraLaunchSupportObservation;
}

/**
 * Installation-scoped launch preparation owner shared by one GhidraProvider.
 * Reuses validated Java probe and LaunchSupport outputs across sessions while
 * re-checking realpath and stat stamps for every result-affecting file on disk.
 */
export class GhidraLaunchPreparation {
  #generation = 0;
  readonly #javaObservations = new Map<string, CachedJavaObservation>();
  readonly #launchSupportObservations = new Map<
    string,
    CachedLaunchSupportObservation
  >();

  clear(): void {
    this.#generation += 1;
    this.#javaObservations.clear();
    this.#launchSupportObservations.clear();
  }

  async observeJava(
    input: GhidraJavaPreparationInput,
  ): Promise<
    Result<GhidraJavaObservation, GhidraJavaProbeFailure | AnalysisError>
  > {
    if (
      input.platform !== HOST_PLATFORM.platform ||
      !isQualifiedCallerPath(input.command, input.platform)
    )
      return input.probe();
    const signal = input.probeOptions.signal;
    if (isAborted(signal))
      return err(cancelledBy("ghidra:java", carriedReason(signal?.reason)));
    const key = javaCacheKey(input);
    const before = await readJavaInputStamp(input);
    if (isAborted(signal))
      return err(cancelledBy("ghidra:java", carriedReason(signal?.reason)));
    const hit = await this.#lookupJavaObservation(key, before, input);
    if (hit !== undefined) return hit;
    this.#javaObservations.delete(key);
    const generation = this.#generation;
    const observed = await input.probe();
    if (
      observed.ok &&
      before !== undefined &&
      this.#generation === generation &&
      !isAborted(signal)
    )
      await this.#storeJavaObservation({
        key,
        generation,
        before,
        input,
        observation: observed.value,
      });
    return observed;
  }

  async #lookupJavaObservation(
    key: string,
    before: StampList | undefined,
    input: GhidraJavaPreparationInput,
  ): Promise<
    | Result<GhidraJavaObservation, GhidraJavaProbeFailure | AnalysisError>
    | undefined
  > {
    const cached = this.#javaObservations.get(key);
    if (
      before === undefined ||
      cached === undefined ||
      !sameStampList(cached.inputStamp, before)
    )
      return undefined;
    const currentHome = await readJavaHomeStamp(
      cached.observation.home,
      input.platform,
    );
    const signal = input.probeOptions.signal;
    if (isAborted(signal))
      return err(cancelledBy("ghidra:java", carriedReason(signal?.reason)));
    if (
      currentHome === undefined ||
      !sameStampList(cached.homeStamp, currentHome)
    )
      return undefined;
    return ok({ ...cached.observation });
  }

  async #storeJavaObservation(entry: {
    readonly key: string;
    readonly generation: number;
    readonly before: StampList;
    readonly input: GhidraJavaPreparationInput;
    readonly observation: GhidraJavaObservation;
  }): Promise<void> {
    const [after, homeStamp] = await Promise.all([
      readJavaInputStamp(entry.input),
      readJavaHomeStamp(entry.observation.home, entry.input.platform),
    ]);
    if (
      this.#generation !== entry.generation ||
      isAborted(entry.input.probeOptions.signal) ||
      after === undefined ||
      homeStamp === undefined ||
      !sameStampList(entry.before, after)
    )
      return;
    setBounded(this.#javaObservations, entry.key, {
      inputStamp: after,
      homeStamp,
      observation: { ...entry.observation },
    });
  }

  async lookupLaunchSupport(
    input: LaunchSupportLookupInput,
  ): Promise<LaunchSupportPreparedLookup> {
    if (
      input.platform !== HOST_PLATFORM.platform ||
      !isQualifiedCallerPath(input.command, input.platform)
    )
      return { hit: false };
    const paths: LaunchSupportStampPaths = {
      javaExecutable: input.command,
      applicationProperties: appendCallerPath(
        input.installRoot,
        "Ghidra/application.properties",
        input.platform,
      ),
      launchProperties: appendCallerPath(
        input.supportRoot,
        "launch.properties",
        input.platform,
      ),
      launchSupportJar: appendCallerPath(
        input.supportRoot,
        "LaunchSupport.jar",
        input.platform,
      ),
    };
    const key = launchSupportCacheKey(input);
    const generation = this.#generation;
    const stamp = await readLaunchSupportStamp(paths);
    if (stamp === undefined || this.#generation !== generation) {
      this.#launchSupportObservations.delete(key);
      return { hit: false };
    }
    const cached = this.#launchSupportObservations.get(key);
    if (cached !== undefined && sameStampList(cached.stamp, stamp))
      return {
        hit: true,
        observation: cloneLaunchSupportObservation(cached.observation),
      };
    this.#launchSupportObservations.delete(key);
    return { hit: false, candidate: { key, generation, stamp, paths } };
  }

  async storeLaunchSupport(
    candidate: LaunchSupportCacheCandidate,
    observation: GhidraLaunchSupportObservation,
  ): Promise<void> {
    if (this.#generation !== candidate.generation) return;
    const after = await readLaunchSupportStamp(candidate.paths);
    if (
      this.#generation !== candidate.generation ||
      after === undefined ||
      !sameStampList(candidate.stamp, after)
    )
      return;
    setBounded(this.#launchSupportObservations, candidate.key, {
      stamp: after,
      observation: cloneLaunchSupportObservation(observation),
    });
  }
}

const javaCacheKey = (input: GhidraJavaPreparationInput): string =>
  JSON.stringify([
    input.platform,
    input.installDir,
    input.command,
    input.environment.JAVA_HOME ?? "",
    ...(input.platform === "darwin"
      ? [input.environment.JAVA_VERSION ?? "", input.environment.HOME ?? ""]
      : []),
  ]);

const launchSupportCacheKey = (input: LaunchSupportLookupInput): string =>
  JSON.stringify([
    input.platform,
    input.installRoot,
    input.command,
    input.javaHomeEnvironment ?? "",
    input.javaVmName ?? "",
  ]);

const setBounded = <Value>(
  map: Map<string, Value>,
  key: string,
  value: Value,
): void => {
  map.delete(key);
  if (map.size >= MAX_PREPARATION_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
};

const cloneLaunchSupportObservation = (
  observation: GhidraLaunchSupportObservation,
): GhidraLaunchSupportObservation => ({
  envvars: observation.envvars.map((entry) => ({ ...entry })),
  envvarsStderr: observation.envvarsStderr,
  vmArguments: [...observation.vmArguments],
  vmargsStderr: observation.vmargsStderr,
});

const isMissingPathError = (cause: unknown): boolean => {
  const code = systemCodeFromError(cause);
  return code === "ENOENT" || code === "ENOTDIR";
};

const statOptionalFile = async (
  path: string,
  checkExecutable = false,
): Promise<EntryStamp | undefined> => {
  try {
    const resolved = await realpath(path);
    const info = await stat(resolved, { bigint: true });
    if (!info.isFile()) return undefined;
    return {
      kind: "file",
      realpath: resolved,
      stamp: fileStatStamp(info),
      ...(checkExecutable ? { executable: isExecutableFileSync(path) } : {}),
    };
  } catch (cause: unknown) {
    return isMissingPathError(cause) ? { kind: "missing" } : undefined;
  }
};

const statRegularFile = async (
  path: string,
  checkExecutable = false,
): Promise<FileEntryStamp | undefined> => {
  const entry = await statOptionalFile(path, checkExecutable);
  return entry?.kind === "file" ? entry : undefined;
};

const statOptionalDirectory = async (
  path: string,
): Promise<EntryStamp | undefined> => {
  try {
    const info = await stat(path, { bigint: true });
    if (!info.isDirectory()) return undefined;
    return { kind: "dir", stamp: fileStatStamp(info) };
  } catch (cause: unknown) {
    return isMissingPathError(cause) ? { kind: "missing" } : undefined;
  }
};

const readJavaInputStamp = async (
  input: GhidraJavaPreparationInput,
): Promise<StampList | undefined> => {
  const launchPropertiesPath = appendCallerPath(
    input.installDir,
    "support/launch.properties",
    input.platform,
  );
  const [applicationProperties, launchProperties, command] = await Promise.all([
    statRegularFile(input.applicationPropertiesPath),
    statOptionalFile(launchPropertiesPath),
    statRegularFile(input.command, true),
  ]);
  if (
    applicationProperties === undefined ||
    launchProperties === undefined ||
    command === undefined
  )
    return undefined;
  const base: EntryStamp[] = [applicationProperties, launchProperties, command];
  if (
    input.platform !== "darwin" ||
    command.realpath !== "/usr/bin/java" ||
    (input.environment.JAVA_HOME ?? "") !== ""
  )
    return base;
  const userJvmDir =
    input.environment.HOME !== undefined && input.environment.HOME !== ""
      ? appendCallerPath(
          input.environment.HOME,
          "Library/Java/JavaVirtualMachines",
          "darwin",
        )
      : undefined;
  const [system, user] = await Promise.all([
    statOptionalDirectory("/Library/Java/JavaVirtualMachines"),
    userJvmDir === undefined
      ? Promise.resolve<EntryStamp>({ kind: "missing" })
      : statOptionalDirectory(userJvmDir),
  ]);
  return system === undefined || user === undefined
    ? undefined
    : [...base, system, user];
};

const readJavaHomeStamp = async (
  home: string,
  platform: NodeJS.Platform,
): Promise<StampList | undefined> => {
  if (!isQualifiedCallerPath(home, platform)) return undefined;
  const javaPath = appendCallerPath(
    home,
    platform === "win32" ? "bin/java.exe" : "bin/java",
    platform,
  );
  const javacPath = appendCallerPath(
    home,
    platform === "win32" ? "bin/javac.exe" : "bin/javac",
    platform,
  );
  const releasePath = appendCallerPath(home, "release", platform);
  const [java, javac, release] = await Promise.all([
    statRegularFile(javaPath, true),
    statOptionalFile(javacPath, true),
    statOptionalFile(releasePath),
  ]);
  return java === undefined || javac === undefined || release === undefined
    ? undefined
    : [java, javac, release];
};

const readLaunchSupportStamp = async (
  paths: LaunchSupportStampPaths,
): Promise<StampList | undefined> => {
  const entries = await Promise.all([
    statRegularFile(paths.javaExecutable, true),
    statRegularFile(paths.applicationProperties),
    statRegularFile(paths.launchProperties),
    statRegularFile(paths.launchSupportJar),
  ]);
  return entries.every((entry): entry is FileEntryStamp => entry !== undefined)
    ? entries
    : undefined;
};

const sameEntryStamp = (left: EntryStamp, right: EntryStamp): boolean => {
  if (left.kind !== right.kind) return false;
  if (left.kind === "missing") return true;
  if (left.kind === "dir")
    return right.kind === "dir" && sameFileStatStamp(left.stamp, right.stamp);
  return (
    right.kind === "file" &&
    left.realpath === right.realpath &&
    left.executable === right.executable &&
    sameFileStatStamp(left.stamp, right.stamp)
  );
};

const sameStampList = (left: StampList, right: StampList): boolean =>
  left.length === right.length &&
  left.every((entry, index) => {
    const other = right[index];
    return other !== undefined && sameEntryStamp(entry, other);
  });
