import type {
  DebuggerCleanupIncomplete,
  DebuggerCleanupIncompleteCode,
} from "../domain/debuggerSessionErrors.js";

export class OwnedDebuggerCleanupError extends AggregateError {
  readonly retainedProcessIds: readonly number[];

  constructor(
    failures: readonly Error[],
    message: string,
    retainedProcessIds: readonly number[],
  ) {
    super(failures, message);
    this.retainedProcessIds = retainedProcessIds;
  }
}

export class OwnedDebuggerStopFailure extends Error {
  readonly code: DebuggerCleanupIncompleteCode;
  constructor(stop: DebuggerCleanupIncomplete) {
    super(stop.reason);
    this.name = "OwnedDebuggerStopFailure";
    this.code = stop.code;
  }
}

const visitCleanupFailure = (
  cause: unknown,
  onError: (error: Error) => void,
): void => {
  const visited = new WeakSet<object>();
  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null || visited.has(node)) return;
    visited.add(node);
    if (node instanceof Error) onError(node);
    if (node instanceof AggregateError)
      for (const error of node.errors) visit(error);
    if (node instanceof Error) visit(node.cause);
  };
  visit(cause);
};

export const retainedDebuggerProcessIds = (
  cause: unknown,
): readonly number[] => {
  const found = new Set<number>();
  visitCleanupFailure(cause, (error) => {
    if (error instanceof OwnedDebuggerCleanupError)
      for (const pid of error.retainedProcessIds) found.add(pid);
  });
  return [...found];
};

export const debuggerCleanupCodes = (
  cause: unknown,
): readonly DebuggerCleanupIncompleteCode[] => {
  const found = new Set<DebuggerCleanupIncompleteCode>();
  visitCleanupFailure(cause, (error) => {
    if (error instanceof OwnedDebuggerStopFailure) found.add(error.code);
  });
  return [...found];
};

export const retainedDebuggerDiagnostics = (
  cause: unknown,
): {
  readonly retained_debugger_pids?: number[];
  readonly debugger_cleanup_codes?: DebuggerCleanupIncompleteCode[];
} => {
  const pids = retainedDebuggerProcessIds(cause);
  const codes = debuggerCleanupCodes(cause);
  return {
    ...(pids.length === 0 ? {} : { retained_debugger_pids: [...pids] }),
    ...(codes.length === 0 ? {} : { debugger_cleanup_codes: [...codes] }),
  };
};

export const retainedDebuggerRemediation = (pids: readonly number[]): string =>
  `REA exits without confirming that the debugger stopped, and no later REA command can retry this cleanup. Check process ${pids.join(", ")} and its target, and stop them if they are still running.`;
