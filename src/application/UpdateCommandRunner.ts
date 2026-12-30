import { spawn } from "cross-spawn";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { spawn as spawnWindows } from "node:child_process";
import { win32 } from "node:path";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { findWindowsExecutable } from "../process/WindowsExecutable.js";
import {
  isWindowsBatchFile,
  windowsBatchCommand,
} from "../process/WindowsBatchCommand.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
} from "../resources/index.js";
import {
  ProviderProcessSupervisor,
  type ProviderProcessSnapshot,
} from "../process/ProviderProcess.js";
import { ProviderStartupDeadline } from "../process/ProviderDeadline.js";
import { err, ok, type Result } from "../domain/result.js";
import { UpdateCommandProgress } from "./UpdateCommandProgress.js";
import type { UpdateOutput } from "./Update.js";
import { withoutPackageRunnerIdentity } from "./ClientRegistrationIdentity.js";
import { errorMessage } from "../kernel/errorMessage.js";

const UPDATE_COMMAND_OUTPUT_BYTES = 4 * 1024 * 1024;
const UPDATE_PROBE_TIMEOUT_MS = 10_000;

export interface UpdateCommandFailure {
  readonly kind: "launch" | "execution";
  readonly detail: string;
}

const commandFailure = (
  detail: string,
  kind: UpdateCommandFailure["kind"] = "execution",
) => err({ kind, detail });

const metadataProbeInterruption = (probe?: ProviderStartupDeadline): string =>
  probe?.interruption === "timeout"
    ? `Update metadata probe timed out after ${String(probe.timeoutMs)} ms.`
    : "Update metadata probe cancelled.";

export class UpdateCommandRunner {
  readonly #resources = new ArtifactResourceScope();
  readonly #controller = new AbortController();
  constructor(private readonly probeTimeoutMs = UPDATE_PROBE_TIMEOUT_MS) {}

  async runProbe(
    command: readonly string[],
    environment: Readonly<NodeJS.ProcessEnv>,
    output: UpdateOutput = "structured",
    workingDirectory?: string,
  ): Promise<Result<string, UpdateCommandFailure>> {
    if (this.#controller.signal.aborted)
      return commandFailure("Update command runner is closed.");
    const deadline = new ProviderStartupDeadline(
      this.probeTimeoutMs,
      this.#controller.signal,
    );
    try {
      return await this.#resources.run(
        () =>
          runUpdateProcess(
            command,
            environment,
            output,
            workingDirectory,
            "complete",
            this.#resources,
            deadline.signal,
            deadline,
          ),
        deadline.signal,
      );
    } catch (cause: unknown) {
      if (
        cause instanceof ArtifactReaderFailure &&
        cause.reason === "cancelled" &&
        deadline.signal.aborted &&
        Object.is(cause.cause, deadline.signal.reason)
      )
        return commandFailure(metadataProbeInterruption(deadline));
      return commandFailure(errorMessage(cause));
    } finally {
      deadline.dispose();
    }
  }

  async runInstall(
    command: readonly string[],
    environment: Readonly<NodeJS.ProcessEnv>,
    output: UpdateOutput,
    workingDirectory?: string,
  ): Promise<Result<string, string>> {
    const signal = this.#controller.signal;
    if (signal.aborted) return err("Update command runner is closed.");
    return this.#resources
      .run(
        () =>
          runUpdateProcess(
            command,
            environment,
            output,
            workingDirectory,
            "diagnostics",
            this.#resources,
            signal,
          ),
        signal,
      )
      .then((result) => (result.ok ? result : err(result.error.detail)))
      .catch((cause: unknown) => err(errorMessage(cause)));
  }

  close(): Promise<void> {
    this.#controller.abort(new Error("Update command runner closed."));
    return this.#resources.close();
  }
}

const runUpdateProcess = async (
  command: readonly string[],
  selectedEnvironment: Readonly<NodeJS.ProcessEnv>,
  output: UpdateOutput,
  workingDirectory: string | undefined,
  retention: "complete" | "diagnostics",
  resources: ArtifactResourceScope,
  lookupSignal: AbortSignal,
  probe?: ProviderStartupDeadline,
): Promise<Result<string, UpdateCommandFailure>> => {
  if (probe?.signal.aborted)
    return commandFailure("Update metadata probe cancelled before launch.");
  const [executable, ...args] = command;
  if (executable === undefined)
    return commandFailure("No executable supplied.", "launch");
  const { platform } = HOST_PLATFORM;
  const environment = snapshotEnvironment(
    withoutPackageRunnerIdentity(selectedEnvironment, platform),
    platform,
  );
  let selectedExecutable = executable;
  let selectedArguments = args;
  let windowsVerbatimArguments = false;
  if (platform === "win32") {
    if (
      !win32.isAbsolute(executable) &&
      !/[\\/]/u.test(executable) &&
      win32.parse(executable).root === ""
    ) {
      const found = await findWindowsExecutable(executable, environment, {
        signal: lookupSignal,
        allowBatch: true,
        ...(workingDirectory === undefined ? {} : { cwd: workingDirectory }),
      });
      if (!found.ok) {
        const failure = found.error;
        return commandFailure(
          failure.kind === "interrupted"
            ? "Update command PATH lookup interrupted before launch."
            : failure.kind === "store_alias"
              ? `Update executable was found only as a Microsoft Store app execution alias: ${failure.path}. Install a non-Store version or use the full path to a non-Store executable.`
              : failure.kind === "inspection"
                ? `Update command PATH candidate could not be inspected: ${failure.path} (${failure.code ?? "unknown"}).`
                : failure.kind === "invalid_extension"
                  ? `Invalid Windows PATHEXT extension: ${failure.extension}`
                  : `Update executable was not found on the selected Windows PATH/PATHEXT: ${executable}`,
          failure.kind === "interrupted" ? "execution" : "launch",
        );
      }
      selectedExecutable = found.value;
    } else {
      selectedExecutable = win32.resolve(
        workingDirectory ?? process.cwd(),
        executable,
      );
    }
    if (isWindowsBatchFile(selectedExecutable)) {
      const invocation = windowsBatchCommand({
        environment,
        batchPath: selectedExecutable,
        arguments: args,
      });
      selectedExecutable = invocation.command;
      selectedArguments = [...invocation.arguments];
      windowsVerbatimArguments = true;
    }
  }
  if (lookupSignal.aborted)
    return commandFailure("Update command cancelled before launch.");
  let child;
  try {
    child = (platform === "win32" ? spawnWindows : spawn)(
      selectedExecutable,
      selectedArguments,
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: environment,
        windowsHide: true,
        windowsVerbatimArguments,
        ...(workingDirectory === undefined ? {} : { cwd: workingDirectory }),
      },
    );
  } catch (cause: unknown) {
    return commandFailure(errorMessage(cause), "launch");
  }
  let spawned = false;
  child.once("spawn", () => {
    spawned = true;
  });
  let processFailure: string | undefined;
  const supervisor = new ProviderProcessSupervisor(
    { process: child, ownsProcessLifetime: true },
    {
      maxDiagnosticBytes: UPDATE_COMMAND_OUTPUT_BYTES,
      onDiagnostic: (event) => {
        if (event.type === "error") processFailure ??= event.message;
      },
    },
  );
  const progress =
    output === "human" ? new UpdateCommandProgress(process.stderr) : undefined;
  if (progress !== undefined) {
    for (const stream of [child.stdout, child.stderr])
      if (stream !== null) progress.pipe(stream);
  }
  let retained = false;
  try {
    // Drain even an oversized reply. Verbosity must not interrupt a package install.
    // Keep the existing launch/signal policy; this collector owns no process-tree authority.
    const completed = await supervisor.waitForOutputClose(
      undefined,
      probe?.signal,
    );
    let interrupted: string | undefined;
    if (!completed) {
      interrupted = metadataProbeInterruption(probe);
      const stopped = await supervisor.stop();
      if (stopped.status === "incomplete") {
        retained = true;
        resources.retain({
          kind: "lease",
          resource: executable,
          lease: {
            release: async () => {
              const retried = await supervisor.stop();
              if (retried.status === "incomplete")
                throw new Error(retried.reason);
            },
          },
        });
        interrupted += ` Cleanup incomplete: ${stopped.reason}`;
      }
    }
    const progressFailure = await progress?.close();
    const snapshot = supervisor.snapshot();
    if (processFailure !== undefined)
      return commandFailure(
        probeFailureDetail(
          interrupted === undefined
            ? processFailure
            : `${processFailure} ${interrupted}`,
          snapshot,
        ),
        spawned ? "execution" : "launch",
      );
    if (interrupted !== undefined)
      return commandFailure(probeFailureDetail(interrupted, snapshot));
    if (snapshot.outputIncomplete === true)
      return commandFailure("Update command output did not close completely.");
    if (retention === "complete" && snapshot.diagnosticTruncated === true)
      return commandFailure(
        `Update command output exceeded the ${UPDATE_COMMAND_OUTPUT_BYTES}-byte complete-output retention budget; reply was not accepted.`,
      );
    if (snapshot.exitCode !== 0 || snapshot.signal !== null) {
      const detail =
        snapshot.stderr.text.trim() ||
        snapshot.stdout.text.trim() ||
        (typeof snapshot.signal === "string"
          ? `Process terminated by ${snapshot.signal}.`
          : typeof snapshot.exitCode === "number"
            ? `Process exited with code ${snapshot.exitCode}.`
            : "Update command failed without a recorded exit status.");
      return commandFailure(
        snapshot.diagnosticTruncated
          ? `${detail}\n[Update diagnostics truncated at ${UPDATE_COMMAND_OUTPUT_BYTES} bytes; later output omitted.]`
          : detail,
      );
    }
    if (
      retention === "complete" &&
      (snapshot.stdout.invalidUtf8 || snapshot.stderr.invalidUtf8)
    )
      return commandFailure(
        "Update command returned invalid UTF-8; complete output is unavailable.",
      );
    if (progressFailure !== undefined)
      return commandFailure(
        `Update progress output failed: ${progressFailure.message}`,
      );
    if (probe?.interruption !== undefined)
      return commandFailure(
        probeFailureDetail(
          probe.interruption === "timeout"
            ? `Update metadata probe timed out after ${String(probe.timeoutMs)} ms.`
            : "Update metadata probe cancelled.",
          snapshot,
        ),
      );
    return ok(retention === "diagnostics" ? "" : snapshot.stdout.text.trim());
  } finally {
    if (!retained) supervisor.dispose();
    await progress?.close();
  }
};

const probeFailureDetail = (
  reason: string,
  snapshot: ProviderProcessSnapshot,
): string =>
  [
    reason,
    snapshot.stdout.text === "" ? "" : `stdout: ${snapshot.stdout.text}`,
    snapshot.stderr.text === "" ? "" : `stderr: ${snapshot.stderr.text}`,
    snapshot.diagnosticTruncated ? "[Update diagnostics truncated.]" : "",
    snapshot.outputIncomplete
      ? "[Update output did not close completely.]"
      : "",
  ]
    .filter((part) => part !== "")
    .join("\n");
