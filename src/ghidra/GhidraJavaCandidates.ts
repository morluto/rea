import { readdirSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { cancelledBy, carriedReason } from "../domain/analysisErrorCore.js";
import type { Result } from "../domain/result.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import {
  ghidraJavaAdmitted,
  ghidraJavaEnvironment,
  homebrewJavaCommands,
  javaLaunchersOnPath,
  type GhidraInstallationInspection,
} from "./GhidraInstallation.js";
import {
  probeGhidraJava,
  type GhidraJavaObservation,
  type GhidraJavaProbeFailure,
  type GhidraJavaProbeOptions,
} from "./GhidraJavaProbe.js";

const OPERATION = "ghidra:java-candidates";

/** An installed JDK that passes every Java-side Ghidra admission check. */
export interface GhidraJavaCandidate {
  readonly home: string;
  readonly version: string;
  readonly major: number;
}

export interface GhidraJavaCandidateHost {
  readonly directoryEntries: (path: string) => readonly string[];
  readonly executable: (path: string) => boolean;
  readonly realpath: (path: string) => string;
  readonly probeJava: (
    command: string,
    environment: NodeJS.ProcessEnv,
    options: GhidraJavaProbeOptions,
  ) =>
    | Result<GhidraJavaObservation, GhidraJavaProbeFailure | AnalysisError>
    | Promise<
        Result<GhidraJavaObservation, GhidraJavaProbeFailure | AnalysisError>
      >;
}

const systemGhidraJavaCandidateHost = (): GhidraJavaCandidateHost => ({
  directoryEntries(directory) {
    try {
      return readdirSync(directory);
    } catch {
      // A missing JVM root only means no candidates there.
      return [];
    }
  },
  executable: isExecutableFileSync,
  realpath(target) {
    try {
      return realpathSync.native(target);
    } catch {
      return target;
    }
  },
  probeJava: probeGhidraJava,
});

/**
 * Launchers worth probing, in preference order: PATH entries, then the JVM
 * roots each platform's installers use. Every listing is complete; the count
 * of distinct JDKs, after realpath deduplication, bounds the probes.
 */
const candidateCommands = (
  installation: GhidraInstallationInspection,
  environment: Readonly<NodeJS.ProcessEnv>,
  host: GhidraJavaCandidateHost,
): readonly string[] => {
  const { platform, architecture } = installation;
  const children = (root: string, launcher: string) =>
    [...host.directoryEntries(root)]
      .sort(compareUnicodeCodePoints)
      .map((entry) => posix.join(root, entry, launcher));
  const onPath = javaLaunchersOnPath(environment, platform);
  if (platform === "darwin")
    return [
      ...onPath,
      ...[
        "/Library/Java/JavaVirtualMachines",
        ...(environment.HOME !== undefined && posix.isAbsolute(environment.HOME)
          ? [posix.join(environment.HOME, "Library/Java/JavaVirtualMachines")]
          : []),
      ].flatMap((root) => children(root, "Contents/Home/bin/java")),
      ...homebrewJavaCommands(
        architecture,
        installation.javaRequirement,
        host.directoryEntries,
      ),
    ];
  if (platform === "linux")
    return [...onPath, ...children("/usr/lib/jvm", "bin/java")];
  return onPath;
};

/**
 * Discover installed JDKs that installation admission would accept, without
 * changing the environment or Ghidra state. Each candidate is probed under
 * the same bounded environment as the installation's own Java check.
 */
export const discoverCompatibleGhidraJavaCandidates = async (
  installation: GhidraInstallationInspection,
  options: {
    readonly environment: Readonly<NodeJS.ProcessEnv>;
    readonly resourceOwner: RetainedResourceScope;
    readonly signal?: AbortSignal;
  },
  host: GhidraJavaCandidateHost = systemGhidraJavaCandidateHost(),
): Promise<readonly GhidraJavaCandidate[]> => {
  const { platform, architecture, javaRequirement } = installation;
  if (javaRequirement.unresolved !== null) return [];
  const path = platform === "win32" ? win32 : posix;
  const identity = (command: string) => path.normalize(host.realpath(command));
  // Commands the installation already probed are not candidates.
  const seen = new Set(
    [
      installation.javaCommand,
      ...(installation.javaDiscoveryFailures ?? []).map(
        ({ command }) => command,
      ),
    ]
      .filter((command) => path.isAbsolute(command))
      .map(identity),
  );
  const environment = ghidraJavaEnvironment(
    undefined,
    options.environment,
    platform,
  );
  const candidates: GhidraJavaCandidate[] = [];
  const homes = new Set<string>();
  for (const command of candidateCommands(
    installation,
    options.environment,
    host,
  )) {
    if (options.signal?.aborted) throw cancelledBy(OPERATION, options.signal);
    if (!host.executable(command)) continue;
    const resolved = identity(command);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const probe = await host.probeJava(command, environment, {
      resourceOwner: options.resourceOwner,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (!probe.ok) {
      if (probe.error instanceof AnalysisError) throw probe.error;
      if (probe.error.cancellation !== undefined)
        throw cancelledBy(
          OPERATION,
          carriedReason(probe.error.cancellation.reason),
        );
      continue;
    }
    const observed = probe.value;
    const home = path.normalize(observed.home);
    if (
      homes.has(home) ||
      !ghidraJavaAdmitted(observed, javaRequirement, platform, architecture)
    )
      continue;
    homes.add(home);
    candidates.push({
      home: observed.home,
      version: observed.version,
      major: observed.major,
    });
  }
  if (options.signal?.aborted) throw cancelledBy(OPERATION, options.signal);
  return candidates.sort(
    (left, right) =>
      right.major - left.major ||
      compareUnicodeCodePoints(left.home, right.home),
  );
};
