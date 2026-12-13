import { GhidraAdmissionError } from "./GhidraAdmissionError.js";
import type {
  GhidraLaunchPreparation,
  GhidraLaunchSupportEntry,
  GhidraLaunchSupportObservation,
} from "./GhidraLaunchPreparation.js";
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

/**
 * The -Xmx value REA passes to Ghidra's JVM and the setting that selected it.
 * This is configuration, not effective or observed JVM memory.
 */
export interface GhidraConfiguredMaxHeap {
  readonly value: string;
  readonly source: (typeof GHIDRA_MAX_HEAP_SETTINGS)[number] | "default";
}

/** Heap settings in analyzeHeadless's precedence; the first nonempty wins. */
export const GHIDRA_MAX_HEAP_SETTINGS = [
  "GHIDRA_HEADLESS_MAXMEM",
  "GHIDRA_MAXMEM",
] as const;

/** Ghidra's analyzeHeadless default, which REA applies when neither setting is set. */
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

const isAborted = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true;

/** Launch coordinates obtained from Ghidra's own release configuration helper. */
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
  readonly launchPreparation?: GhidraLaunchPreparation;
}): Promise<{
  readonly command: string;
  readonly arguments: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly configuredMaxHeap?: GhidraConfiguredMaxHeap;
  /** Frozen argfile references for wrappers which launch their own JVM. */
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
  const isolatedProperties = [
    `-Duser.home=${options.homeRoot}`,
    `-Djava.io.tmpdir=${options.tempRoot}`,
  ];
  const environment = {
    ...snapshotEnvironment(options.environment, options.platform),
  };
  const cacheableInput =
    options.launchPreparation !== undefined &&
    isCacheableLaunchEnvironment(environment);
  const prepared = cacheableInput
    ? await lookupPreparedLaunchSupport(options, {
        installRoot,
        supportRoot,
        command,
        javaHomeEnvironment: environment.JAVA_HOME ?? "",
      })
    : undefined;
  const resolved = prepared?.hit
    ? await applyPreparedLaunchSupport(
        prepared.observation,
        environment,
        options,
      )
    : await runLaunchSupport({
        command,
        installRoot,
        supportRoot,
        isolatedProperties,
        environment,
        prepared,
        options,
      });
  return {
    command,
    environment,
    configuredMaxHeap: resolved.configuredMaxHeap,
    ...(resolved.preparedJdkJavaOptions === undefined
      ? {}
      : { preparedJdkJavaOptions: resolved.preparedJdkJavaOptions }),
    arguments: buildLaunchArguments({
      vmArguments: resolved.vmArguments,
      platform: options.platform,
      configuredMaxHeap: resolved.configuredMaxHeap,
      isolatedProperties,
      installRoot,
      arguments: options.arguments,
    }),
  };
};

const applyPreparedLaunchSupport = async (
  observation: GhidraLaunchSupportObservation,
  environment: NodeJS.ProcessEnv,
  options: {
    readonly platform: NodeJS.Platform;
    readonly signal?: AbortSignal;
    readonly resourceScope?: ArtifactResourceScope;
    readonly argumentFileRoot?: string;
    readonly onStderr: (mode: "-envvars" | "-vmargs", stderr: string) => void;
  },
) => {
  options.onStderr("-envvars", observation.envvarsStderr);
  const applied = await applyLaunchSupportEnvironment(
    environment,
    observation.envvars,
    options,
  );
  if (isAborted(options.signal))
    throw new GhidraLaunchSupportError(
      "-vmargs",
      new ExecFileOutputCancelledError(options.signal?.reason),
    );
  options.onStderr("-vmargs", observation.vmargsStderr);
  return {
    ...applied,
    vmArguments: observation.vmArguments,
  };
};

const runLaunchSupport = async (input: {
  readonly command: string;
  readonly installRoot: string;
  readonly supportRoot: string;
  readonly isolatedProperties: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly prepared:
    | Awaited<ReturnType<GhidraLaunchPreparation["lookupLaunchSupport"]>>
    | undefined;
  readonly options: {
    readonly platform: NodeJS.Platform;
    readonly javaVmName?: string;
    readonly homeRoot: string;
    readonly tempRoot: string;
    readonly signal?: AbortSignal;
    readonly resourceScope?: ArtifactResourceScope;
    readonly argumentFileRoot?: string;
    readonly onStderr: (mode: "-envvars" | "-vmargs", stderr: string) => void;
    readonly launchPreparation?: GhidraLaunchPreparation;
  };
}) => {
  const {
    command,
    installRoot,
    supportRoot,
    isolatedProperties,
    environment,
    prepared,
    options,
  } = input;
  const supportArguments = [
    ...isolatedProperties,
    // Only identified HotSpot VMs have these unified-logging semantics. OpenJ9
    // uses different -Xlog behavior; missing VM identity must stay unknown.
    ...(/^(?:OpenJDK|Java HotSpot\(TM\)) (?:64-Bit )?(?:Server|Client|Zero) VM$/u.test(
      options.javaVmName ?? "",
    )
      ? ["-Xlog:disable", "-Xlog:all=warning:stderr"]
      : []),
    "-cp",
    appendCallerPath(supportRoot, "LaunchSupport.jar", options.platform),
    "LaunchSupport",
    installRoot,
  ];
  const supportOutput = async (phase: "-envvars" | "-vmargs") => {
    try {
      return await execFileOutput(command, [...supportArguments, phase], {
        env: environment,
        maxBuffer: GHIDRA_LAUNCH_SUPPORT_CAPTURE_BYTES,
        // Wait for the helper's exit on abort so no probe outlives its owner.
        stopSignal: "SIGTERM",
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (cause: unknown) {
      throw new GhidraLaunchSupportError(phase, cause);
    }
  };
  const configuredEnvironment = await supportOutput("-envvars");
  options.onStderr("-envvars", configuredEnvironment.stderr);
  const envvars = parseLaunchSupportEnvvars(
    configuredEnvironment.stdout,
    options.platform,
  );
  const applied = await applyLaunchSupportEnvironment(
    environment,
    envvars,
    options,
  );
  const configuredArguments = await supportOutput("-vmargs");
  options.onStderr("-vmargs", configuredArguments.stderr);
  const vmArguments = parseLaunchSupportVmArguments(configuredArguments.stdout);
  if (
    prepared !== undefined &&
    !prepared.hit &&
    prepared.candidate !== undefined &&
    options.launchPreparation !== undefined &&
    !isAborted(options.signal) &&
    applied.preparedJdkJavaOptions === undefined &&
    isCacheableLaunchEnvironment(environment) &&
    !containsSessionRoot(
      [
        configuredEnvironment.stdout,
        configuredEnvironment.stderr,
        configuredArguments.stdout,
        configuredArguments.stderr,
      ],
      options.homeRoot,
      options.tempRoot,
    )
  )
    await options.launchPreparation.storeLaunchSupport(prepared.candidate, {
      envvars,
      envvarsStderr: configuredEnvironment.stderr,
      vmArguments,
      vmargsStderr: configuredArguments.stderr,
    });
  return {
    ...applied,
    vmArguments,
  };
};

const isCacheableLaunchEnvironment = (
  environment: Readonly<NodeJS.ProcessEnv>,
): boolean =>
  (environment.JAVA_TOOL_OPTIONS ?? "") === "" &&
  (environment._JAVA_OPTIONS ?? "") === "" &&
  (environment.JDK_JAVA_OPTIONS ?? "") === "";

const containsSessionRoot = (
  outputs: readonly string[],
  homeRoot: string,
  tempRoot: string,
): boolean =>
  outputs.some(
    (output) =>
      (homeRoot !== "" && output.includes(homeRoot)) ||
      (tempRoot !== "" && output.includes(tempRoot)),
  );

const lookupPreparedLaunchSupport = async (
  options: {
    readonly platform: NodeJS.Platform;
    readonly javaVmName?: string;
    readonly signal?: AbortSignal;
    readonly launchPreparation?: GhidraLaunchPreparation;
  },
  coordinates: {
    readonly installRoot: string;
    readonly supportRoot: string;
    readonly command: string;
    readonly javaHomeEnvironment: string;
  },
) => {
  if (isAborted(options.signal))
    throw new GhidraLaunchSupportError(
      "-envvars",
      new ExecFileOutputCancelledError(options.signal?.reason),
    );
  const prepared = await options.launchPreparation!.lookupLaunchSupport({
    platform: options.platform,
    installRoot: coordinates.installRoot,
    supportRoot: coordinates.supportRoot,
    command: coordinates.command,
    javaHomeEnvironment: coordinates.javaHomeEnvironment,
    ...(options.javaVmName === undefined
      ? {}
      : { javaVmName: options.javaVmName }),
  });
  if (isAborted(options.signal))
    throw new GhidraLaunchSupportError(
      "-envvars",
      new ExecFileOutputCancelledError(options.signal?.reason),
    );
  return prepared;
};

const parseLaunchSupportEnvvars = (
  stdout: string,
  platform: NodeJS.Platform,
): readonly GhidraLaunchSupportEntry[] => {
  const entries: GhidraLaunchSupportEntry[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    if (line === "") continue;
    const separator = line.indexOf("=");
    const sourceKey = line.slice(0, separator);
    const key = platform === "win32" ? sourceKey.toUpperCase() : sourceKey;
    if (separator < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key))
      throw new GhidraAdmissionError("invalid_environment_entry", {
        check: separator < 1 ? "separator" : "key",
        line: line.length <= 1024 ? line : line.slice(0, 1024),
        ...(line.length <= 1024 ? {} : { line_truncated: 1 }),
      });
    entries.push({ key, value: line.slice(separator + 1) });
  }
  return entries;
};

const applyLaunchSupportEnvironment = async (
  environment: NodeJS.ProcessEnv,
  entries: readonly GhidraLaunchSupportEntry[],
  options: {
    readonly platform: NodeJS.Platform;
    readonly signal?: AbortSignal;
    readonly resourceScope?: ArtifactResourceScope;
    readonly argumentFileRoot?: string;
  },
): Promise<{
  readonly configuredMaxHeap: GhidraConfiguredMaxHeap;
  readonly preparedJdkJavaOptions?: string;
}> => {
  for (const { key, value } of entries)
    if ((environment[key] ?? "") === "") environment[key] = value;
  const configuredMaxHeap = selectedMaxHeap(environment);
  // The merged environment becomes the analysis JVM's environment, and the
  // JVM applies these options variables automatically. An injected
  // -Dos.arch/-Dos.name there selects an unvalidated native directory without
  // appearing in vmArguments, so reject the effective values as well.
  // JDK_JAVA_OPTIONS is the only helper variable the launched JVM expands as
  // argument files. Inspect those effective tokens with the same
  // platform-override policy. JAVA_TOOL_OPTIONS and _JAVA_OPTIONS treat @file
  // as an unrecognized option rather than expanding it.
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
  return {
    configuredMaxHeap,
    ...(preparedJdkJavaOptions === undefined ? {} : { preparedJdkJavaOptions }),
  };
};

const parseLaunchSupportVmArguments = (stdout: string): readonly string[] => {
  const vmArguments = stdout.split(/\r?\n/u).filter((line) => line !== "");
  const invalidArgument = vmArguments.find(
    (argument) => !argument.startsWith("-") || argument.includes("\0"),
  );
  if (invalidArgument !== undefined)
    throw new GhidraAdmissionError("invalid_jvm_argument", {
      check: invalidArgument.includes("\0") ? "nul" : "prefix",
    });
  rejectJvmPlatformOverrides(vmArguments);
  return vmArguments;
};

const buildLaunchArguments = (options: {
  readonly vmArguments: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly configuredMaxHeap: GhidraConfiguredMaxHeap;
  readonly isolatedProperties: readonly string[];
  readonly installRoot: string;
  readonly arguments: readonly string[];
}): readonly string[] => [
  ...options.vmArguments,
  ...(options.platform === "darwin" ? ["-Xdock:name=Ghidra-Headless"] : []),
  `-Xmx${options.configuredMaxHeap.value}`,
  "-XX:ParallelGCThreads=2",
  "-XX:CICompilerCount=2",
  "-Djava.awt.headless=true",
  ...options.isolatedProperties,
  "-showversion",
  "-cp",
  appendCallerPath(
    options.installRoot,
    "Ghidra/Framework/Utility/lib/Utility.jar",
    options.platform,
  ),
  "ghidra.Ghidra",
  "ghidra.app.util.headless.AnalyzeHeadless",
  ...options.arguments,
];

const selectedMaxHeap = (
  environment: NodeJS.ProcessEnv,
): GhidraConfiguredMaxHeap => {
  for (const source of GHIDRA_MAX_HEAP_SETTINGS) {
    const value = environment[source];
    if (value !== undefined && value !== "") return { value, source };
  }
  return { value: GHIDRA_DEFAULT_MAX_HEAP, source: "default" };
};
