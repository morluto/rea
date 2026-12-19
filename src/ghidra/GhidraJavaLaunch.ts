import { GhidraAdmissionError } from "./GhidraAdmissionError.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { appendCallerPath } from "../filesystem/callerPath.js";
import { dirname } from "node:path";
import {
  type ArtifactResourceScope,
  ArtifactReaderFailure,
} from "../resources/index.js";
import {
  jvmEnvironmentArguments,
  prepareJdkJavaOptions,
  rejectJvmPlatformOverrides,
} from "./GhidraJavaOptions.js";
import {
  execFileOutput,
  ExecFileOutputCancelledError,
  execFileOutputFailure,
  type ExecFileOutputFailure,
} from "../process/ExecFileOutput.js";

export const GHIDRA_LAUNCH_SUPPORT_CAPTURE_BYTES = 64 * 1024;

export interface GhidraConfiguredMaxHeap {
  readonly value: string;
  readonly source: (typeof GHIDRA_MAX_HEAP_SETTINGS)[number] | "default";
}

export const GHIDRA_MAX_HEAP_SETTINGS = [
  "GHIDRA_HEADLESS_MAXMEM",
  "GHIDRA_MAXMEM",
] as const;

const GHIDRA_DEFAULT_MAX_HEAP = "2G";
type LaunchSupportPhase = "-envvars" | "-vmargs" | "JDK_JAVA_OPTIONS";
type LaunchSupportOutcome = Omit<
  ExecFileOutputFailure,
  "killed" | "outputTruncated"
> & {
  readonly killed: boolean | null;
  readonly outputTruncated: boolean | null;
};

export class GhidraLaunchSupportError extends Error {
  readonly outcome: LaunchSupportOutcome | undefined;
  readonly cancellation: { readonly reason: unknown } | undefined;

  constructor(phase: LaunchSupportPhase, cause: unknown) {
    super(`Ghidra LaunchSupport ${phase} failed`, { cause });
    this.name = "GhidraLaunchSupportError";
    this.cancellation =
      cause instanceof ExecFileOutputCancelledError
        ? { reason: cause.cause }
        : cause instanceof ArtifactReaderFailure
          ? cause.cancellation
          : undefined;
    const outcome = execFileOutputFailure(cause);
    this.outcome =
      outcome === undefined
        ? undefined
        : {
            ...outcome,
            killed: this.cancellation === undefined ? outcome.killed : null,
            outputTruncated:
              this.cancellation === undefined ? outcome.outputTruncated : null,
          };
  }
}

export const ghidraJavaLaunch = async (options: {
  readonly platform: NodeJS.Platform;
  readonly analyzeHeadlessPath: string;
  readonly javaHome?: string;
  readonly javaVmName?: string;
  readonly homeRoot: string;
  readonly tempRoot: string;
  readonly arguments: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly resourceScope?: ArtifactResourceScope;
  readonly argumentFileRoot?: string;
  readonly onStderr: (mode: "-envvars" | "-vmargs", stderr: string) => void;
}): Promise<{
  readonly command: string;
  readonly arguments: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly configuredMaxHeap?: GhidraConfiguredMaxHeap;
  readonly preparedJdkJavaOptions?: string;
}> => {
  const supportRoot = dirname(options.analyzeHeadlessPath);
  const installRoot = dirname(supportRoot);
  const selectedJavaHome = options.javaHome ?? options.environment.JAVA_HOME;
  const command =
    selectedJavaHome === undefined
      ? options.platform === "win32"
        ? "java.exe"
        : "java"
      : appendCallerPath(
          selectedJavaHome,
          `bin/${options.platform === "win32" ? "java.exe" : "java"}`,
          options.platform,
        );
  const hotSpot =
    /^(?:OpenJDK|Java HotSpot\(TM\)) (?:64-Bit )?(?:Server|Client|Zero) VM$/u.test(
      options.javaVmName ?? "",
    );
  const isolatedArguments = [
    `-Duser.home=${options.homeRoot}`,
    `-Djava.io.tmpdir=${options.tempRoot}`,
    // HotSpot can leave shared hsperfdata files outside java.io.tmpdir.
    // The Windows wrapper already supplies this via JDK_JAVA_OPTIONS.
    ...(hotSpot && options.platform !== "win32" ? ["-XX:-UsePerfData"] : []),
  ];
  const supportArguments = [
    ...isolatedArguments,
    ...(hotSpot ? ["-Xlog:disable", "-Xlog:all=warning:stderr"] : []),
    "-cp",
    appendCallerPath(supportRoot, "LaunchSupport.jar", options.platform),
    "LaunchSupport",
    installRoot,
  ];
  const environment = {
    ...snapshotEnvironment(options.environment, options.platform),
  };
  const supportOutput = async (phase: "-envvars" | "-vmargs") => {
    try {
      return await execFileOutput(command, [...supportArguments, phase], {
        env: environment,
        maxBuffer: GHIDRA_LAUNCH_SUPPORT_CAPTURE_BYTES,
        stopSignal: "SIGTERM",
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (cause: unknown) {
      throw new GhidraLaunchSupportError(phase, cause);
    }
  };
  const configuredEnvironment = await supportOutput("-envvars");
  options.onStderr("-envvars", configuredEnvironment.stderr);
  for (const line of configuredEnvironment.stdout.split(/\r?\n/u)) {
    if (line === "") continue;
    const separator = line.indexOf("=");
    const sourceKey = line.slice(0, separator);
    const key =
      options.platform === "win32" ? sourceKey.toUpperCase() : sourceKey;
    if (separator < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key))
      throw new GhidraAdmissionError("invalid_environment_entry", {
        check: separator < 1 ? "separator" : "key",
        line: line.length <= 1024 ? line : line.slice(0, 1024),
        ...(line.length <= 1024 ? {} : { line_truncated: 1 }),
      });
    if ((environment[key] ?? "") === "")
      environment[key] = line.slice(separator + 1);
  }
  const configuredMaxHeap = selectedMaxHeap(environment);
  for (const key of ["JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS"] as const)
    rejectJvmPlatformOverrides(jvmEnvironmentArguments(environment[key] ?? ""));
  const preparedJdkJavaOptions = await prepareJdkJavaOptions(
    environment.JDK_JAVA_OPTIONS ?? "",
    {
      ...(options.resourceScope === undefined
        ? {}
        : { resources: options.resourceScope }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.argumentFileRoot === undefined
        ? {}
        : { directory: options.argumentFileRoot }),
      platform: options.platform,
    },
  ).catch((cause: unknown) => {
    if (cause instanceof ArtifactReaderFailure)
      throw new GhidraLaunchSupportError("JDK_JAVA_OPTIONS", cause);
    throw cause;
  });
  if (preparedJdkJavaOptions !== undefined)
    environment.JDK_JAVA_OPTIONS = preparedJdkJavaOptions;
  const configuredArguments = await supportOutput("-vmargs");
  options.onStderr("-vmargs", configuredArguments.stderr);
  const vmArguments = configuredArguments.stdout
    .split(/\r?\n/u)
    .filter((line) => line !== "");
  const invalidArgument = vmArguments.find(
    (argument) => !argument.startsWith("-") || argument.includes("\0"),
  );
  if (invalidArgument !== undefined)
    throw new GhidraAdmissionError("invalid_jvm_argument", {
      check: invalidArgument.includes("\0") ? "nul" : "prefix",
    });
  rejectJvmPlatformOverrides(vmArguments);
  return {
    command,
    environment,
    configuredMaxHeap,
    ...(preparedJdkJavaOptions === undefined ? {} : { preparedJdkJavaOptions }),
    arguments: [
      ...vmArguments,
      ...(options.platform === "darwin" ? ["-Xdock:name=Ghidra-Headless"] : []),
      `-Xmx${configuredMaxHeap.value}`,
      "-XX:ParallelGCThreads=2",
      "-XX:CICompilerCount=2",
      "-Djava.awt.headless=true",
      ...isolatedArguments,
      "-showversion",
      "-cp",
      appendCallerPath(
        installRoot,
        "Ghidra/Framework/Utility/lib/Utility.jar",
        options.platform,
      ),
      "ghidra.Ghidra",
      "ghidra.app.util.headless.AnalyzeHeadless",
      ...options.arguments,
    ],
  };
};

const selectedMaxHeap = (
  environment: NodeJS.ProcessEnv,
): GhidraConfiguredMaxHeap => {
  for (const source of GHIDRA_MAX_HEAP_SETTINGS) {
    const value = environment[source];
    if (value !== undefined && value !== "") return { value, source };
  }
  return { value: GHIDRA_DEFAULT_MAX_HEAP, source: "default" };
};
