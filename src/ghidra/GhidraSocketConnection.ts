import type { ArtifactResourceScope } from "../resources/index.js";
import {
  attachLocalSocket,
  connectLocalSocketOnce,
  type AttachedLocalSocket,
  type LocalSocketHandlers,
} from "../process/LocalSocketConnection.js";

import { err, ok, type Result } from "../domain/result.js";
import type { ProviderStartupDeadline } from "../process/ProviderDeadline.js";
import { ghidraStartupTimeout } from "./GhidraClientStartup.js";
import type {
  GhidraSessionError,
  GhidraSessionFailureFactory,
} from "./GhidraSessionError.js";
import {
  type GhidraEndpoint,
  observeGhidraEndpoint,
} from "./GhidraTransport.js";

export interface GhidraSocketConnectOptions {
  readonly endpoint: GhidraEndpoint;
  readonly resourceScope: ArtifactResourceScope;
  readonly deadline: ProviderStartupDeadline;
  readonly failure: GhidraSessionFailureFactory;
  readonly isClosed: () => boolean;
  readonly processExited: () => boolean;
  readonly handlers: LocalSocketHandlers;
}

export const connectGhidraSocket = async (
  options: GhidraSocketConnectOptions,
): Promise<Result<AttachedLocalSocket, GhidraSessionError>> => {
  while (options.deadline.remainingMs() > 0) {
    if (options.deadline.signal.aborted)
      return err(interruptionFailure(options));
    if (options.isClosed())
      return err(options.failure("cancelled", "Ghidra startup was closed"));
    if (options.processExited())
      return err(
        options.failure("process", "Ghidra exited before bridge startup"),
      );
    const observed = await observeGhidraEndpoint(options.endpoint, {
      signal: options.deadline.signal,
      resourceScope: options.resourceScope,
    });
    if (!observed.ok) {
      if (
        observed.error.kind !== "cancelled" ||
        options.deadline.interruption === undefined
      )
        return observed;
      return err(interruptionFailure(options, observed.error));
    }
    if (observed.value === null) {
      if ((await options.deadline.wait(50)) === "aborted")
        return err(interruptionFailure(options));
      continue;
    }
    const connected = await connectLocalSocketOnce(
      observed.value,
      options.deadline.signal,
    );
    if (connected.ok)
      return ok(attachLocalSocket(connected.value, options.handlers));
    if ((await options.deadline.wait(50)) === "aborted")
      return err(interruptionFailure(options));
  }
  return err(ghidraStartupTimeout(options.deadline, options.failure));
};

const interruptionFailure = (
  options: GhidraSocketConnectOptions,
  cause?: GhidraSessionError,
): GhidraSessionError => {
  const failure =
    options.deadline.interruption === "cancelled"
      ? options.failure("cancelled", "Ghidra startup was cancelled", cause, {
          cancellation: { reason: options.deadline.signal.reason },
        })
      : ghidraStartupTimeout(options.deadline, options.failure, cause);
  return cause?.cleanupFailure === undefined
    ? failure
    : failure.withCleanupFailure(cause.cleanupFailure);
};
