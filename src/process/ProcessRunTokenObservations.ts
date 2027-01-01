import { PackagedDarwinHelperError } from "./packagedDarwinHelper.js";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import { DarwinProcessOwnershipInspectionError } from "./DarwinProcessRunTokenReader.js";
import {
  assertProcessOwnershipInspectionActive,
  rethrowProcessOwnershipInspectionFailure,
} from "./ProcessInspectionCancellation.js";
import type {
  ProcessOwnershipHost,
  ProcessRunTokenObservation,
  ProcessTableEntry,
} from "./ProcessOwnership.js";
import { liveProcesses } from "./ProcessOwnershipProcessTree.js";
import { errorMessage } from "../kernel/errorMessage.js";

export const rethrowInspectionFailure = (cause: unknown): void => {
  if (cause instanceof PackagedDarwinHelperError) throw cause;
  if (
    cause instanceof DarwinProcessOwnershipInspectionError &&
    (cause.cleanupOwner !== undefined || cause.cleanupFailure !== undefined)
  )
    throw cause;
  rethrowProcessOwnershipInspectionFailure(cause);
};

export class ProcessRunTokenReadError extends Error {
  readonly _tag = "ProcessRunTokenReadError";
  constructor(
    readonly pid: number,
    readonly availability: "absent" | "unavailable",
    readonly reason: string,
  ) {
    super(`Run token for PID ${String(pid)}: ${reason}`);
    this.name = "ProcessRunTokenReadError";
  }
}

export const processRunIdFromEnvironment = (
  environment: Readonly<Record<string, string>>,
): string | undefined =>
  Object.hasOwn(environment, "REA_PROCESS_RUN_ID")
    ? environment.REA_PROCESS_RUN_ID
    : undefined;

export const readProcessRunToken = async (
  host: ProcessOwnershipHost,
  pid: number,
  signal?: AbortSignal,
): Promise<ProcessRunTokenObservation> => {
  assertProcessOwnershipInspectionActive(signal);
  try {
    const environment =
      signal === undefined
        ? await host.environment(pid)
        : await host.environment(pid, signal);
    assertProcessOwnershipInspectionActive(signal);
    return {
      state: "readable",
      runId: processRunIdFromEnvironment(environment),
    };
  } catch (cause: unknown) {
    rethrowInspectionFailure(cause);
    const code = systemCodeFromError(cause);
    return {
      state: "unavailable",
      ...(code === undefined ? {} : { code }),
      reason: errorMessage(cause),
    };
  }
};

export async function* readProcessRunTokens(
  host: ProcessOwnershipHost,
  processes: readonly ProcessTableEntry[],
  signal?: AbortSignal,
): AsyncGenerator<{
  readonly process: ProcessTableEntry;
  readonly observation: ProcessRunTokenObservation;
}> {
  assertProcessOwnershipInspectionActive(signal);
  if (processes.length === 0) return;
  let batch: ReadonlyMap<number, ProcessRunTokenObservation> | undefined;
  let batchFailure: string | undefined;
  if (host.runTokens !== undefined) {
    try {
      batch =
        signal === undefined
          ? await host.runTokens(processes)
          : await host.runTokens(processes, signal);
    } catch (cause: unknown) {
      rethrowInspectionFailure(cause);
      batchFailure = errorMessage(cause);
    }
  }
  for (const process of processes) {
    assertProcessOwnershipInspectionActive(signal);
    let observation = batch?.get(process.pid);
    if (observation === undefined) {
      observation = await readProcessRunToken(host, process.pid, signal);
      if (observation.state === "unavailable" && batchFailure !== undefined)
        observation = {
          ...observation,
          reason: `${observation.reason}; run-token batch failed: ${batchFailure}`,
        };
    }
    assertProcessOwnershipInspectionActive(signal);
    yield { process, observation };
  }
}

export const readRunTokenCarriers = async (
  host: ProcessOwnershipHost,
  runId: string,
  signal?: AbortSignal,
): Promise<readonly ProcessTableEntry[]> => {
  const carriers: ProcessTableEntry[] = [];
  const processes = liveProcesses(
    signal === undefined
      ? await host.listProcesses()
      : await host.listProcesses(signal),
  );
  for await (const { process, observation } of readProcessRunTokens(
    host,
    processes,
    signal,
  ))
    if (observation.state === "readable" && observation.runId === runId)
      carriers.push(process);
  return carriers;
};
