import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { cancelledBy, carriedReason } from "../domain/analysisErrorCore.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import { isExecutableFileSync } from "../filesystem/regularFileProbe.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import type { GhidraInstallationInspection } from "./GhidraInstallation.js";
import {
  ghidraDiscoveryDirectoryEntries,
  ghidraJavaAdmitted,
  ghidraJavaEnvironment,
  homebrewJavaCommands,
  javaLaunchersOnPath,
  type GhidraJavaSelectionHost,
} from "./GhidraJavaSelection.js";
import { probeGhidraJava } from "./GhidraJavaProbe.js";

const OPERATION = "ghidra:java-candidates";

export interface GhidraJavaCandidate {
  readonly home: string;
  readonly version: string;
  readonly major: number;
}

export type GhidraJavaCandidateHost = Required<
  Pick<GhidraJavaSelectionHost, "directoryEntries" | "executable" | "probeJava">
> & { readonly realpath: (path: string) => string };

const systemGhidraJavaCandidateHost = (): GhidraJavaCandidateHost => ({
  directoryEntries: ghidraDiscoveryDirectoryEntries,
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
  if (
    javaRequirement.unresolved !== null ||
    installation.javaProbeFailure?.timeoutMs !== undefined ||
    installation.javaProbeFailure?.processObservationFailure !== undefined
  )
    return [];
  const path = platform === "win32" ? win32 : posix;
  const identity = (command: string) => path.normalize(host.realpath(command));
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
      if (probe.error.processObservationFailure !== undefined) break;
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
