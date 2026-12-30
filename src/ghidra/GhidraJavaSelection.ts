import { readdirSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import type { Result } from "../domain/result.js";
import { appendCallerPath } from "../filesystem/callerPath.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import {
  posixPathCandidates,
  windowsPathCandidates,
} from "../process/executableSearch.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import {
  ghidraJavaMajorAccepted,
  type GhidraJavaRequirement,
} from "./GhidraInstallationPolicy.js";
import type {
  GhidraJavaObservation,
  GhidraJavaProbeFailure,
  GhidraJavaProbeOptions,
} from "./GhidraJavaProbe.js";
import {
  jvmOsArchNativeDirectory,
  jvmOsNameMatchesPlatform,
  NATIVE_PLATFORMS,
} from "./GhidraNativePlatform.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";

export interface GhidraJavaSelectionHost {
  executable(path: string): boolean;
  directoryEntries?(path: string): readonly string[];
  probeJava(
    command: string,
    environment: NodeJS.ProcessEnv,
    options: GhidraJavaProbeOptions,
  ):
    | Result<GhidraJavaObservation, GhidraJavaProbeFailure | AnalysisError>
    | Promise<
        Result<GhidraJavaObservation, GhidraJavaProbeFailure | AnalysisError>
      >;
}

export const javaLaunchersOnPath = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): readonly string[] => {
  if (platform === "win32") {
    const search = windowsPathCandidates("java.exe", environment, {
      relativeEntries: "skip",
    });
    return search.ok ? [...search.value].map(({ path }) => path) : [];
  }
  return [
    ...posixPathCandidates("java", environment.PATH ?? "", {
      relativeEntries: "skip",
    }),
  ].map(({ path }) => path);
};

export const homebrewJavaCommands = (
  architecture: NodeJS.Architecture,
  requirement: GhidraJavaRequirement,
  directoryEntries: (directory: string) => readonly string[],
): readonly string[] =>
  (architecture === "arm64"
    ? ["/opt/homebrew", "/usr/local"]
    : ["/usr/local", "/opt/homebrew"]
  ).flatMap((prefix) => {
    const opt = posix.join(prefix, "opt");
    const versioned = directoryEntries(opt)
      .filter((name) => /^openjdk@[1-9][0-9]*$/u.test(name))
      .map((name) => ({ name, major: Number(name.slice("openjdk@".length)) }))
      .filter(
        ({ major }) =>
          Number.isSafeInteger(major) &&
          ghidraJavaMajorAccepted(major, requirement),
      )
      .sort((left, right) => left.major - right.major)
      .map(({ name }) => name);
    return ["openjdk", ...versioned].map((formula) =>
      posix.join(opt, formula, "libexec/openjdk.jdk/Contents/Home/bin/java"),
    );
  });

/**
 * Whether an observed JVM passes every Java-side admission check: the
 * declared bounds, a 64-bit full JDK, and an os.name/os.arch pair that selects
 * the host's validated native decompiler directory. Unknown facts never pass.
 */
export const ghidraJavaAdmitted = (
  observation: GhidraJavaObservation,
  requirement: GhidraJavaRequirement,
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): boolean =>
  ghidraJavaRuntimeSupported(observation, requirement) &&
  NATIVE_PLATFORMS[platform]?.[architecture] !== undefined &&
  jvmOsArchNativeDirectory(platform, observation.osArch) ===
    NATIVE_PLATFORMS[platform]?.[architecture] &&
  observation.osName !== undefined &&
  jvmOsNameMatchesPlatform(platform, observation.osName);

export const ghidraJavaRuntimeSupported = (
  observation: GhidraJavaObservation,
  requirement: GhidraJavaRequirement,
): boolean =>
  ghidraJavaMajorAccepted(observation.major, requirement) &&
  observation.bits === 64 &&
  observation.runtime === "jdk";

export const ghidraJavaEnvironment = (
  javaHome: string | undefined,
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const selectedEnvironment = snapshotEnvironment(environment, platform);
  const boundedEnvironment = {
    ...selectedEnvironment,
    _JAVA_OPTIONS: "",
    JAVA_TOOL_OPTIONS: "",
    JDK_JAVA_OPTIONS: "",
    GHIDRA_JAVA_OPTIONS: "",
  };
  return javaHome === undefined
    ? boundedEnvironment
    : {
        ...boundedEnvironment,
        JAVA_HOME: javaHome,
        PATH: `${appendCallerPath(javaHome, "bin", platform)}${platform === "win32" ? win32.delimiter : posix.delimiter}${selectedEnvironment.PATH ?? ""}`,
      };
};

export const ghidraDiscoveryDirectoryEntries = (
  path: string,
): readonly string[] => {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
};

export const stableJavaHome = (
  observedHome: string,
  selectedHome: string | undefined,
  platform: NodeJS.Platform,
): string => {
  if (platform !== HOST_PLATFORM.platform) return observedHome;
  const sameHome = (candidate: string): boolean => {
    try {
      return (
        realpathSync.native(candidate) === realpathSync.native(observedHome)
      );
    } catch (cause: unknown) {
      void cause;
      return false;
    }
  };
  if (selectedHome !== undefined)
    return sameHome(selectedHome) ? selectedHome : observedHome;
  if (platform !== "darwin") return observedHome;
  const parsed = posix.parse(observedHome);
  const segments = observedHome.slice(parsed.root.length).split(posix.sep);
  const cellarIndex = segments.length - 7;
  const formula = segments[cellarIndex + 1];
  const version = segments[cellarIndex + 2];
  if (
    cellarIndex < 0 ||
    segments[cellarIndex] !== "Cellar" ||
    formula === undefined ||
    formula.length === 0 ||
    version === undefined ||
    version.length === 0 ||
    segments.slice(cellarIndex + 3).join("/") !==
      "libexec/openjdk.jdk/Contents/Home"
  )
    return observedHome;
  const prefix = posix.join(parsed.root, ...segments.slice(0, cellarIndex));
  const candidate = posix.join(
    prefix,
    "opt",
    formula,
    "libexec/openjdk.jdk/Contents/Home",
  );
  return sameHome(candidate) ? candidate : observedHome;
};

export interface GhidraJavaSelection {
  readonly javaCommand: string;
  readonly java: GhidraJavaObservation | undefined;
  readonly javaProbeFailure: GhidraJavaProbeFailure | undefined;
  readonly javaDiscoveryFailures: readonly {
    readonly command: string;
    readonly failure: GhidraJavaProbeFailure;
  }[];
}

export const selectGhidraJava = async (
  options: {
    readonly javaHome: string | undefined;
    readonly environment: Readonly<NodeJS.ProcessEnv>;
    readonly resourceOwner: RetainedResourceScope;
    readonly signal?: AbortSignal;
    readonly probe: boolean;
    readonly platform: NodeJS.Platform;
    readonly architecture: NodeJS.Architecture;
    readonly javaRequirement: GhidraJavaRequirement;
  },
  host: GhidraJavaSelectionHost,
): Promise<GhidraJavaSelection> => {
  const { platform, architecture, javaRequirement } = options;
  const homebrewJavaCandidates = () =>
    homebrewJavaCommands(
      architecture,
      javaRequirement,
      (directory) => host.directoryEntries?.(directory) ?? [],
    ).filter((candidate) => host.executable(candidate));
  const selectedJava: {
    command: string;
    source: "configured" | "path" | "homebrew" | "default";
  } = (() => {
    if (options.javaHome !== undefined)
      return {
        source: "configured",
        command: appendCallerPath(
          options.javaHome,
          `bin/${platform === "win32" ? "java.exe" : "java"}`,
          platform,
        ),
      };
    for (const javaOnPath of javaLaunchersOnPath(options.environment, platform))
      if (host.executable(javaOnPath))
        return { source: "path", command: javaOnPath };
    if (platform === "win32") return { source: "default", command: "java.exe" };
    if (platform !== "darwin") return { source: "default", command: "java" };
    const homebrew = homebrewJavaCandidates()[0];
    return homebrew === undefined
      ? { source: "default", command: "/usr/bin/java" }
      : { source: "homebrew", command: homebrew };
  })();
  let javaCommand = selectedJava.command;
  let javaProbe = options.probe
    ? await host.probeJava(
        javaCommand,
        ghidraJavaEnvironment(options.javaHome, options.environment, platform),
        {
          resourceOwner: options.resourceOwner,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      )
    : undefined;
  if (
    javaProbe !== undefined &&
    !javaProbe.ok &&
    javaProbe.error instanceof AnalysisError
  )
    throw javaProbe.error;
  const javaDiscoveryFailures: {
    command: string;
    failure: GhidraJavaProbeFailure;
  }[] = [];
  if (
    platform === "darwin" &&
    options.javaHome === undefined &&
    selectedJava.source !== "configured" &&
    javaProbe !== undefined &&
    !javaProbe.ok &&
    !(javaProbe.error instanceof AnalysisError) &&
    javaProbe.error.code !== "version_unresolved" &&
    javaProbe.error.timeoutMs === undefined &&
    javaProbe.error.processObservationFailure === undefined &&
    javaProbe.error.cancellation === undefined &&
    !options.signal?.aborted
  ) {
    javaDiscoveryFailures.push({
      command: javaCommand,
      failure: javaProbe.error,
    });
    for (const candidate of homebrewJavaCandidates()) {
      if (candidate === selectedJava.command) continue;
      const fallback = await host.probeJava(
        candidate,
        ghidraJavaEnvironment(undefined, options.environment, platform),
        {
          resourceOwner: options.resourceOwner,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      );
      if (fallback.ok) {
        javaCommand = candidate;
        javaProbe = fallback;
        break;
      }
      const failure = fallback.error;
      if (failure instanceof AnalysisError) throw failure;
      javaDiscoveryFailures.push({ command: candidate, failure });
      if (
        failure.cancellation !== undefined ||
        failure.processObservationFailure !== undefined ||
        options.signal?.aborted
      ) {
        javaCommand = candidate;
        javaProbe = fallback;
        break;
      }
    }
  }
  return {
    javaCommand,
    java: javaProbe?.ok === true ? javaProbe.value : undefined,
    javaProbeFailure:
      javaProbe !== undefined &&
      !javaProbe.ok &&
      !(javaProbe.error instanceof AnalysisError)
        ? javaProbe.error
        : undefined,
    javaDiscoveryFailures,
  };
};
