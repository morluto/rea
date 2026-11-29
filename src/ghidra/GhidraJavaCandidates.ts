import { randomUUID } from "node:crypto";
import { readdirSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import type { Result } from "../domain/result.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import { prepareOwnedCommand, runOwnedCommand } from "../process/OwnedCommand.js";
import type { ProviderProcessSnapshot } from "../process/ProviderProcess.js";
import { analysisClientFailureForOperation } from "../providers/AnalysisClientFailure.js";
import {
  ghidraJavaMajorAccepted,
  type GhidraJavaRequirement,
} from "./GhidraInstallationPolicy.js";
import {
  probeGhidraJava,
  type GhidraJavaObservation,
  type GhidraJavaProbeFailure,
  type GhidraJavaProbeOptions,
} from "./GhidraJavaProbe.js";

/** Bound directory scans and JVM spawns during doctor remediation discovery. */
export const MAX_JDK_CANDIDATE_DIRECTORY_ENTRIES = 64;
export const MAX_JDK_CANDIDATE_PROBES = 16;
const JAVA_HOME_LIST_MAX_OUTPUT_BYTES = 64 * 1024;
const MACOS_JAVA_HOME_BINARY = "/usr/libexec/java_home";
const LINUX_JVM_ROOT = "/usr/lib/jvm";

/** Verified 64-bit full JDK that satisfies Ghidra's declared Java bounds. */
export interface GhidraJavaCandidate {
  readonly home: string;
  readonly version: string;
  readonly major: number;
}

export interface GhidraJavaCandidateHost {
  readonly directoryEntries: (path: string) => readonly string[];
  readonly executable: (path: string) => boolean;
  readonly realpath: (path: string) => string;
  readonly listMacOsJavaHomes: (
    environment: NodeJS.ProcessEnv,
    options: {
      readonly resourceOwner: RetainedResourceScope;
      readonly signal?: AbortSignal;
    },
  ) => Promise<readonly string[]>;
  readonly probeJava: (
    command: string,
    environment: NodeJS.ProcessEnv,
    options: GhidraJavaProbeOptions,
  ) => Promise<
    Result<GhidraJavaObservation, GhidraJavaProbeFailure | AnalysisError>
  >;
}

/** Parse `/usr/libexec/java_home -V` lines into candidate JDK home paths. */
export const parseMacOsJavaHomeList = (output: string): readonly string[] => {
  const homes: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/u)) {
    const match = rawLine.match(/^\s+\S.*"\s+(\/.*)$/u);
    const home = match?.[1]?.trim();
    if (home !== undefined && home.length > 0 && !seen.has(home)) {
      seen.add(home);
      homes.push(home);
    }
  }
  return homes;
};

const listMacOsJavaHomesFromSystem = async (
  environment: NodeJS.ProcessEnv,
  options: {
    readonly resourceOwner: RetainedResourceScope;
    readonly signal?: AbortSignal;
  },
): Promise<readonly string[]> => {
  if (!isExecutableFileSync(MACOS_JAVA_HOME_BINARY)) return [];
  let observed: ProviderProcessSnapshot | undefined;
  try {
    return await options.resourceOwner.run(async () => {
      await prepareOwnedCommand(options.signal);
      await runOwnedCommand(
        {
          command: MACOS_JAVA_HOME_BINARY,
          arguments: ["-V"],
          runId: randomUUID(),
          expectedCommand: null,
          hostEnvironment: environment,
          sweepTokenOwnedProcesses: true,
        },
        {
          timeoutMs: 5000,
          diagnosticBytes: JAVA_HOME_LIST_MAX_OUTPUT_BYTES,
          acceptNonZeroExit: true,
          observeCompleted: (snapshot) => {
            observed = snapshot;
          },
        },
        {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      if (observed === undefined) return [];
      return parseMacOsJavaHomeList(
        `${observed.stderr.text}\n${observed.stdout.text}`,
      );
    });
  } catch (cause: unknown) {
    const clientFailure = analysisClientFailureForOperation(
      cause,
      "ghidra",
      "ghidra:java-candidates",
    );
    if (clientFailure.name === "AnalysisCancelledError" || clientFailure.cleanupIncomplete)
      throw clientFailure;
    return [];
  }
};

export const systemGhidraJavaCandidateHost = (): GhidraJavaCandidateHost => ({
  directoryEntries(directory) {
    try {
      return readdirSync(directory);
    } catch {
      return [];
    }
  },
  executable: isExecutableFileSync,
  realpath(target) {
    try {
      return realpathSync(target);
    } catch {
      return target;
    }
  },
  listMacOsJavaHomes: listMacOsJavaHomesFromSystem,
  probeJava: probeGhidraJava,
});

const collectPlatformCandidateCommands = async (
  requirement: GhidraJavaRequirement,
  options: {
    readonly environment: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
    readonly architecture: NodeJS.Architecture;
    readonly resourceOwner: RetainedResourceScope;
    readonly signal?: AbortSignal;
  },
  host: GhidraJavaCandidateHost,
): Promise<readonly string[]> => {
  if (options.platform === "darwin") {
    const listedHomes = await host.listMacOsJavaHomes(options.environment, {
      resourceOwner: options.resourceOwner,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const prefixes =
      options.architecture === "arm64"
        ? ["/opt/homebrew", "/usr/local"]
        : ["/usr/local", "/opt/homebrew"];
    const homebrewCommands = prefixes.flatMap((prefix) => {
      const opt = posix.join(prefix, "opt");
      const versioned = host
        .directoryEntries(opt)
        .slice(0, MAX_JDK_CANDIDATE_DIRECTORY_ENTRIES)
        .filter((name) => /^openjdk@[1-9][0-9]*$/u.test(name))
        .map((name) => ({
          name,
          major: Number(name.slice("openjdk@".length)),
        }))
        .filter(
          ({ major }) =>
            Number.isSafeInteger(major) &&
            ghidraJavaMajorAccepted(major, requirement),
        )
        .sort((left, right) => right.major - left.major)
        .map(({ name }) => name);
      return ["openjdk", ...versioned].map((formula) =>
        posix.join(opt, formula, "libexec/openjdk.jdk/Contents/Home/bin/java"),
      );
    });
    return [
      ...listedHomes.map((home) => posix.join(home, "bin/java")),
      ...homebrewCommands,
    ];
  }
  if (options.platform === "linux") {
    return host
      .directoryEntries(LINUX_JVM_ROOT)
      .slice(0, MAX_JDK_CANDIDATE_DIRECTORY_ENTRIES)
      .sort(compareUnicodeCodePoints)
      .map((entry) => posix.join(LINUX_JVM_ROOT, entry, "bin/java"));
  }
  return [];
};

/**
 * Discover installed 64-bit full JDKs that satisfy `requirement` without
 * mutating environment or Ghidra state.
 */
export const discoverCompatibleGhidraJavaCandidates = async (
  requirement: GhidraJavaRequirement,
  options: {
    readonly environment: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
    readonly architecture: NodeJS.Architecture;
    readonly excludeCommand?: string;
    readonly resourceOwner: RetainedResourceScope;
    readonly signal?: AbortSignal;
  },
  host: GhidraJavaCandidateHost = systemGhidraJavaCandidateHost(),
): Promise<readonly GhidraJavaCandidate[]> => {
  if (requirement.unresolved !== null || options.signal?.aborted) return [];
  const rawCommands = await collectPlatformCandidateCommands(
    requirement,
    options,
    host,
  );
  const pathImpl = options.platform === "win32" ? win32 : posix;
  const seenCommands = new Set<string>();
  if (options.excludeCommand !== undefined) {
    seenCommands.add(pathImpl.normalize(options.excludeCommand));
    seenCommands.add(pathImpl.normalize(host.realpath(options.excludeCommand)));
  }
  const probeQueue: string[] = [];
  for (const command of rawCommands) {
    if (probeQueue.length >= MAX_JDK_CANDIDATE_PROBES) break;
    if (!host.executable(command)) continue;
    const normalized = pathImpl.normalize(command);
    const resolved = pathImpl.normalize(host.realpath(command));
    if (seenCommands.has(normalized) || seenCommands.has(resolved)) continue;
    seenCommands.add(normalized);
    seenCommands.add(resolved);
    probeQueue.push(command);
  }

  const candidates: GhidraJavaCandidate[] = [];
  const seenHomes = new Set<string>();
  const probeEnvironment: NodeJS.ProcessEnv = { ...options.environment };
  delete probeEnvironment.JAVA_HOME;
  for (const command of probeQueue) {
    if (options.signal?.aborted) break;
    const probe = await host.probeJava(command, probeEnvironment, {
      resourceOwner: options.resourceOwner,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (!probe.ok) {
      if (probe.error instanceof AnalysisError) throw probe.error;
      continue;
    }
    const observed = probe.value;
    if (
      observed.bits !== 64 ||
      observed.runtime !== "jdk" ||
      !ghidraJavaMajorAccepted(observed.major, requirement)
    )
      continue;
    const home = pathImpl.normalize(observed.home);
    if (seenHomes.has(home)) continue;
    seenHomes.add(home);
    candidates.push({
      home: observed.home,
      version: observed.version,
      major: observed.major,
    });
  }
  return candidates.sort(
    (left, right) =>
      right.major - left.major ||
      compareUnicodeCodePoints(left.home, right.home),
  );
};
