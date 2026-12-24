import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { randomUUID } from "node:crypto";
import {
  ArtifactResourceScope,
  type ArtifactResourceOwner,
  AnalysisCleanupLease,
} from "../resources/index.js";
import { CallerAbort, OwnerCancellation } from "../domain/analysisErrorCore.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  ProviderProcessSupervisor,
  spawnOwnedProviderProcess,
} from "../process/ProviderProcess.js";
import { cleanupOwnedProcessGroup } from "../process/ProcessOwnership.js";
import {
  ownedCommandResources,
  prepareOwnedCommand,
} from "../process/OwnedCommand.js";
import { retainArtifactCommandCleanup } from "../providers/OwnedCommandCleanup.js";
import { BoundedOutputExcerpt } from "../process/BoundedOutputExcerpt.js";
import { throwIfSetupCancelled } from "./SetupCancellation.js";

const PLUGIN_COMMAND_CAPTURE_LIMIT = 64 * 1024;

export interface SetupPluginCommandResult {
  readonly exitCode: string | number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stdoutTruncated?: boolean;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnError?: string;
  readonly cleanupFailure?: string;
  readonly interruptedSignal?: string;
}

export type SetupPluginCommandLauncher = (
  command: string,
  arguments_: readonly string[],
  options: {
    readonly env: Readonly<NodeJS.ProcessEnv>;
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly platform: NodeJS.Platform;
    readonly resources: ArtifactResourceScope;
    readonly signal?: AbortSignal;
    readonly launcher?: typeof spawnOwnedProviderProcess;
    readonly prepare?: (signal?: AbortSignal) => Promise<void>;
    readonly windowsVerbatimArguments?: boolean;
  },
) => Promise<SetupPluginCommandResult>;

export const launchSetupPluginCommand: SetupPluginCommandLauncher = (
  command,
  arguments_,
  options,
) => {
  const environment = snapshotEnvironment(options.env, options.platform);
  return options.resources.run(async () => {
    throwIfSetupCancelled(options.signal);
    const stdout = new BoundedOutputExcerpt(PLUGIN_COMMAND_CAPTURE_LIMIT);
    const stderr = new BoundedOutputExcerpt(PLUGIN_COMMAND_CAPTURE_LIMIT);
    const controller = new AbortController();
    const cancel = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
    let timedOut = false;
    let spawnError: string | undefined;
    let cleanupFailure: string | undefined;
    let interruptedSignal: NodeJS.Signals | undefined;
    let supervisor: ProviderProcessSupervisor | undefined;
    let resource: ArtifactResourceOwner | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const signalHandlers = new Map<NodeJS.Signals, () => void>(
      FORWARD_SIGNALS.map((signal) => [
        signal,
        () => {
          if (interruptedSignal !== undefined) return;
          interruptedSignal = signal;
          controller.abort(
            CallerAbort.forProcessSignal(
              signal === "SIGINT" ? "SIGINT" : "SIGTERM",
            ),
          );
        },
      ]),
    );
    for (const [signal, handler] of signalHandlers) process.on(signal, handler);
    try {
      await (options.prepare ?? prepareOwnedCommand)(options.signal);
      throwIfSetupCancelled(options.signal);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(OwnerCancellation.deadlineElapsed);
      }, options.timeoutMs);
      const launched = await (options.launcher ?? spawnOwnedProviderProcess)({
        command,
        arguments: arguments_,
        cwd: options.cwd,
        hostEnvironment: environment,
        platform: options.platform,
        runId: `rea-plugin-command-${randomUUID()}`,
        expectedCommand: null,
        sweepTokenOwnedProcesses: true,
        ...(options.windowsVerbatimArguments === undefined
          ? {}
          : { windowsVerbatimArguments: options.windowsVerbatimArguments }),
        signal: controller.signal,
      });
      supervisor = new ProviderProcessSupervisor(
        {
          ...launched,
          ownsProcessLifetime: true,
          cleanup:
            launched.cleanup ??
            (() => cleanupOwnedProcessGroup(launched.ownership)),
        },
        {
          captureStdout: false,
          maxDiagnosticBytes: 0,
          onDiagnostic: (event) => {
            if (event.type === "error") spawnError = event.message;
          },
        },
      );
      const owner = supervisor;
      const lease = new AnalysisCleanupLease(async () => {
        const stopped = await owner.stop();
        if (stopped.status === "incomplete" || stopped.status === "not-owned")
          throw new Error(
            stopped.status === "incomplete"
              ? stopped.reason
              : "Plugin command ownership was not confirmed.",
          );
      }, ownedCommandResources(launched.ownership));
      resource = { kind: "lease", resource: command, lease };
      options.resources.retain(resource);
      launched.process.stdout?.on("data", (chunk: Buffer) =>
        stdout.append(chunk),
      );
      launched.process.stderr?.on("data", (chunk: Buffer) =>
        stderr.append(chunk),
      );
      await supervisor.waitForOutputClose(undefined, controller.signal);
    } catch (cause: unknown) {
      retainArtifactCommandCleanup(
        cause,
        options.resources,
        "setup-plugin-command",
      );
      if (!controller.signal.aborted) spawnError = errorMessage(cause);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      try {
        if (resource !== undefined) {
          const released = await options.resources.release(resource);
          if (released.kind === "failed") throw released.cause;
        }
      } catch (cause: unknown) {
        cleanupFailure = errorMessage(cause);
      }
      for (const [signal, handler] of signalHandlers)
        process.removeListener(signal, handler);
      options.signal?.removeEventListener("abort", cancel);
    }
    throwIfSetupCancelled(options.signal);
    const exit = supervisor?.observedExit();
    return {
      exitCode: exit?.code ?? exit?.signal ?? null,
      signal: exit?.signal ?? null,
      stdout: stdout.text,
      stdoutTruncated: stdout.truncated,
      stderr: stderr.text,
      timedOut,
      ...(spawnError === undefined ? {} : { spawnError }),
      ...(cleanupFailure === undefined ? {} : { cleanupFailure }),
      ...(interruptedSignal === undefined ? {} : { interruptedSignal }),
    };
  });
};

const FORWARD_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
