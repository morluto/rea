import { randomUUID } from "node:crypto";
import {
  OwnedCommandFailure,
  runOwnedCommand,
} from "../../dist/process/OwnedCommand.js";
import { prepareProcessOwnershipInspection } from "../../dist/process/ProcessOwnershipObservation.js";
import { retainOwnedCommandCleanup } from "../../dist/providers/OwnedCommandCleanup.js";

export class ExperimentCommandCleanupFailure extends Error {
  constructor(result) {
    super(`Experiment cleanup remains ${result.status}`);
    this.name = "ExperimentCommandCleanupFailure";
    this.result = result;
  }
}

async function settleOwnedResources(
  owners,
  preparationOwners,
  cleanupOutcomes,
) {
  const failures = [];
  for (const owner of owners) {
    try {
      if (preparationOwners.has(owner)) {
        await owner.close();
        owners.delete(owner);
        preparationOwners.delete(owner);
        continue;
      }
      const stopped = await owner.stop();
      if (stopped.status === "incomplete" || stopped.status === "not-owned")
        failures.push(
          new ExperimentCommandCleanupFailure(
            cleanupOutcomes.get(owner) ?? stopped,
          ),
        );
      else owners.delete(owner);
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length) {
    const error = new AggregateError(failures, "Experiment cleanup failed");
    error.cleanupOwners = owners;
    error.retryCleanup = () =>
      settleOwnedResources(owners, preparationOwners, cleanupOutcomes);
    throw error;
  }
}

const EXPERIMENT_TERMINATION = { signal: "SIGTERM", graceMs: 10_000 };

export async function withCommands(
  work,
  {
    runCommand = runOwnedCommand,
    prepareOwnership = prepareProcessOwnershipInspection,
  } = {},
) {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted)
      controller.abort(new Error("Experiment cancelled"));
  };
  const cancelled = () =>
    new OwnedCommandFailure("cancelled", "Experiment cancelled", null, null, {
      cause: controller.signal.reason,
      cancellation: { reason: controller.signal.reason },
    });
  const owners = new Set();
  const cleanupOutcomes = new Map();
  const preparationOwners = new Set();
  const preparationScope = {
    retain: (owner) => {
      owners.add(owner);
      preparationOwners.add(owner);
    },
  };
  const active = new Set();
  const commandFailures = new Set();
  let accepting = true;
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  const execute = async (command, args, options) => {
    try {
      if (controller.signal.aborted) throw controller.signal.reason;
      await prepareOwnership(controller.signal);
    } catch (cause) {
      retainOwnedCommandCleanup(
        cause,
        preparationScope,
        "aapt2-prototype",
        "prepare_command",
      );
      if (controller.signal.aborted && cause === controller.signal.reason)
        throw cancelled();
      throw cause;
    }
    const result = await runCommand(
      {
        command,
        arguments: args,
        runId: randomUUID(),
        expectedCommand: null,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.environment === undefined
          ? {}
          : { hostEnvironment: options.environment }),
      },
      {
        timeoutMs: options.timeoutMs ?? 60_000,
        diagnosticBytes: options.maxBytes ?? 1024 * 1024,
        acceptNonZeroExit: options.acceptNonZeroExit ?? false,
        termination: EXPERIMENT_TERMINATION,
      },
      {
        signal: controller.signal,
        retainCleanup: (owner, stopped) => {
          owners.add(owner);
          if (stopped?.status === "incomplete")
            cleanupOutcomes.set(owner, stopped);
        },
      },
    );
    return {
      stdout: result.stdout.text,
      stderr: result.stderr.text,
      code: result.exitCode,
    };
  };
  const run = (command, args, options = {}) => {
    if (!accepting)
      return Promise.reject(
        new OwnedCommandFailure(
          "cancelled",
          "Experiment command scope is closed",
        ),
      );
    const running = execute(command, args, options);
    const settled = running.then(
      () => {},
      (cause) => {
        commandFailures.add(cause);
      },
    );
    active.add(settled);
    void settled.then(() => active.delete(settled));
    return running;
  };
  try {
    let value;
    const failures = [];
    try {
      value = await work(run, controller.signal);
    } catch (cause) {
      failures.push(cause);
    }
    accepting = false;
    await Promise.all(active);
    for (const cause of commandFailures)
      if (!failures.includes(cause)) failures.push(cause);
    let cleanup;
    try {
      await settleOwnedResources(owners, preparationOwners, cleanupOutcomes);
    } catch (cause) {
      cleanup = cause;
    }
    if (
      controller.signal.aborted &&
      !failures.some(
        (failure) =>
          failure instanceof OwnedCommandFailure &&
          failure.cancellation?.reason === controller.signal.reason,
      )
    )
      failures.push(cancelled());
    if (cleanup !== undefined) {
      const error = new AggregateError(
        [...failures, ...cleanup.errors],
        "Experiment cleanup failed",
        { cause: failures[0] },
      );
      error.cleanupOwners = owners;
      error.retryCleanup = cleanup.retryCleanup;
      throw error;
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "Experiment work failed", {
        cause: failures[0],
      });
    return value;
  } finally {
    accepting = false;
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}
