import {
  ArtifactResourceScope,
  AnalysisCleanupLease,
} from "../resources/index.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SWIFTC_INTERRUPT } from "../process/DarwinProcessRunTokenReader.js";
import {
  ExecFileOutputCancelledError,
  execFileOutput,
  execFileOutputFailure,
  spawnCapacityExhausted,
} from "../process/ExecFileOutput.js";
import {
  findPackagedDarwinHelper,
  PackagedDarwinHelperError,
} from "../process/packagedDarwinHelper.js";
import { safeParseJson } from "../domain/safeJson.js";
import { malformedInput } from "../domain/parseFailure.js";
import { DEFAULT_NATIVE_UI_DEADLINE_MS } from "../domain/native/nativeDeadlines.js";
import type { NativeUiHelper } from "./NativeUiObservation.js";
import { PackagedNativeUiReply } from "./NativeUiHelperReply.js";
import { NATIVE_UI_HELPER_MAX_BUFFER } from "./NativeUiOutputBudget.js";

export interface NativeUiHelperRuntime {
  readonly invoke: NativeUiHelper;
  readonly cleanupLease: AnalysisCleanupLease;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  close(): Promise<void>;
  resources(): readonly string[];
}

const packagedHelperPath = fileURLToPath(
  new URL("../../bridge/native/rea-native-ui", import.meta.url),
);

const compileNativeUiHelper = async (
  root: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  deadlineMs: number,
  signal: AbortSignal,
): Promise<string> => {
  const output = join(root, "observer");
  const main = join(root, "main.swift");
  await symlink(
    fileURLToPath(
      new URL("../../bridge/native/ReaNativeUI.swift", import.meta.url),
    ),
    main,
  );
  // Keep swiftc's intermediate objects inside the removable root.
  const compilerTemporary = join(root, "tmp");
  await mkdir(compilerTemporary);
  await execFileOutput(
    "/usr/bin/xcrun",
    [
      "swiftc",
      "-module-cache-path",
      join(root, "modules"),
      fileURLToPath(
        new URL("../../bridge/native/NativeUIChildren.swift", import.meta.url),
      ),
      fileURLToPath(
        new URL("../../bridge/native/NativeUIValues.swift", import.meta.url),
      ),
      main,
      "-o",
      output,
    ],
    {
      timeout: deadlineMs,
      maxBuffer: 1024 * 1024,
      stopSignal: SWIFTC_INTERRUPT,
      env: { ...environment, TMPDIR: compilerTemporary },
      signal,
    },
  );
  return output;
};

/** Use the installed helper or lazily compile one in an owned temporary root. */
export const createNativeUiHelperRuntime = (
  environment: Readonly<NodeJS.ProcessEnv>,
  deadlineMs = DEFAULT_NATIVE_UI_DEADLINE_MS,
): NativeUiHelperRuntime => {
  const selectedEnvironment = snapshotEnvironment(
    environment,
    HOST_PLATFORM.platform,
  );
  const deadlineSignal = AbortSignal.timeout(deadlineMs);
  const operations = new ArtifactResourceScope();
  // Both helper stages share the selected deadline. A shorter fixed exec
  // timeout would fail the subprocess before that deadline and hide it.
  let root: string | undefined;
  let preparation: Promise<string> | undefined;
  const cleanupLease = new AnalysisCleanupLease(async () => {
    await operations.close();
    if (root !== undefined) {
      await rm(root, { recursive: true, force: true });
      root = undefined;
      preparation = undefined;
    }
  });
  const prepare = async (signal: AbortSignal): Promise<string> => {
    const packaged = findPackagedDarwinHelper(packagedHelperPath);
    if (packaged !== undefined) return packaged;

    root = await mkdtemp(join(tmpdir(), "rea-native-ui-"));
    return compileNativeUiHelper(root, selectedEnvironment, deadlineMs, signal);
  };
  const invoke: NativeUiHelper = (parameters, callerSignal) =>
    operations.run(async () => {
      const signal =
        callerSignal === undefined
          ? deadlineSignal
          : AbortSignal.any([callerSignal, deadlineSignal]);
      if (signal.aborted) throw new ExecFileOutputCancelledError(signal.reason);
      preparation ??= prepare(signal);
      const executable = await preparation;
      const output = await execFileOutput(
        executable,
        [JSON.stringify(parameters)],
        {
          timeout: deadlineMs,
          maxBuffer: NATIVE_UI_HELPER_MAX_BUFFER,
          stopSignal: "SIGTERM",
          env: selectedEnvironment,
          signal,
        },
      ).catch((cause: unknown) => {
        if (
          executable !== packagedHelperPath ||
          cause instanceof ExecFileOutputCancelledError
        )
          throw cause;
        const failure = execFileOutputFailure(cause);
        if (failure === undefined || failure.code === "ETIMEDOUT") throw cause;
        if (failure.spawnFailed === true && !spawnCapacityExhausted(failure))
          throw new PackagedDarwinHelperError(executable, cause);
        throw new PackagedDarwinHelperError(
          executable,
          cause,
          "Check the reported helper error, host resources, and macOS permissions.",
        );
      });
      const parsed = safeParseJson(output.stdout);
      if (!parsed.ok) {
        const failure = malformedInput(
          "native-ui-helper-output",
          `Native helper returned invalid JSON: ${parsed.error}`,
          { cause: parsed.cause },
        );
        throw executable === packagedHelperPath
          ? new PackagedDarwinHelperError(executable, failure)
          : failure;
      }
      return executable === packagedHelperPath
        ? new PackagedNativeUiReply(executable, parsed.value)
        : parsed.value;
    });
  return {
    invoke,
    cleanupLease,
    signal: deadlineSignal,
    deadlineMs,
    close: () => cleanupLease.release(),
    resources: () => (root === undefined ? [] : [root]),
  };
};
