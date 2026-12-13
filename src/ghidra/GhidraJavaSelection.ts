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

/** Host observations Java selection and JDK discovery depend on. */
export interface GhidraJavaSelectionHost {
  executable(path: string): boolean;
  /** Optional best-effort enumeration of installed Homebrew opt aliases. */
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

/**
 * Absolute `java` launchers on the caller's PATH, in search order. Relative
 * entries stay out: the caller's working directory cannot select the runtime.
 */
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

/**
 * Homebrew OpenJDK launchers for the host's preferred prefix order: the
 * unversioned formula, then versioned formulae inside `requirement`, lowest
 * major first. Formula names are filtered before any other selection.
 */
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

/** Environment that makes an explicitly selected JDK win over PATH discovery. */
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

/** Directory names for optional JDK discovery; an unreadable root lists none. */
export const ghidraDiscoveryDirectoryEntries = (
  path: string,
): readonly string[] => {
  try {
    return readdirSync(path);
  } catch {
    // Optional discovery cannot replace explicit Java selection or admission.
    return [];
  }
};

/** Preserve a proven caller alias, or an active Homebrew keg alias. */
export const stableJavaHome = (
  observedHome: string,
  selectedHome: string | undefined,
  platform: NodeJS.Platform,
): string => {
  // Compare paths only with the matching host filesystem semantics.
  if (platform !== HOST_PLATFORM.platform) return observedHome;
  const sameHome = (candidate: string): boolean => {
    try {
      return (
        realpathSync.native(candidate) === realpathSync.native(observedHome)
      );
    } catch (cause: unknown) {
      // Missing or unresolved aliases do not prove identity.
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

/** One host Java selection: the probed command, its outcome, and fallbacks tried. */
export interface GhidraJavaSelection {
  readonly javaCommand: string;
  readonly java: GhidraJavaObservation | undefined;
  readonly javaProbeFailure: GhidraJavaProbeFailure | undefined;
  readonly javaDiscoveryFailures: readonly {
    readonly command: string;
    readonly failure: GhidraJavaProbeFailure;
  }[];
}

/**
 * Select and probe the JVM an installation will use: an explicit JAVA_HOME,
 * then an absolute PATH launcher, then (on macOS) Homebrew OpenJDK. On macOS a
 * PATH or default launcher that cannot start falls back to Homebrew formulae
 * inside the declared bounds. With `probe` false no JVM is executed.
 */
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
    // Resolve the PATH launcher here so the probed command is the identity
    // later consumers see. The Windows owned-process launcher also admits only
    // absolute executable paths, never a bare java.exe.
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
      if (failure.cancellation !== undefined || options.signal?.aborted) {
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
