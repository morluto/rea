import { isAborted } from "../domain/analysisErrorCore.js";
import type { FileHandle, open } from "node:fs/promises";

import { OwnedFileHandle } from "./OwnedFileHandle.js";
import {
  openRegularFile,
  RegularFileAdmissionFailure,
  assertRegularFileActive,
  RegularFileOperationCancelled,
  type StableRegularFileDescriptor,
} from "./RegularFile.js";

export type RegularFileOperationOutcome<Value> =
  | { readonly kind: "completed"; readonly value: Value }
  | { readonly kind: "failed"; readonly cause: unknown };

type CompletedRegularFileOutcome<Value> = Extract<
  RegularFileOperationOutcome<Value>,
  { readonly kind: "completed" }
>;

export class OwnedRegularFileOperationFailure extends Error {
  readonly _tag: string = "OwnedRegularFileOperationFailure";

  constructor(readonly operationCause: unknown) {
    super("Owned regular-file operation failed", { cause: operationCause });
    this.name = this._tag;
  }
}

export class RegularFileCancelled<Value = unknown> extends Error {
  readonly _tag = "RegularFileCancelled";
  readonly outcome: CompletedRegularFileOutcome<Value>;
  readonly reason: unknown;

  constructor(
    readonly path: string,
    readonly owner: OwnedFileHandle,
    completion: {
      readonly outcome: CompletedRegularFileOutcome<Value>;
      readonly reason: unknown;
    },
  ) {
    super(`Regular file operation cancelled after closing ${path}`, {
      cause: completion.reason,
    });
    this.name = this._tag;
    this.outcome = completion.outcome;
    this.reason = completion.reason;
  }
}

export interface RegularFileCleanupFacts<Value = unknown> {
  readonly path: string;
  readonly owner: OwnedFileHandle;
  readonly outcome: RegularFileOperationOutcome<Value>;
  readonly cleanupCause: unknown;
  readonly retention?:
    | { readonly kind: "not_requested" }
    | { readonly kind: "callback_returned" }
    | { readonly kind: "callback_threw"; readonly cause: unknown }
    | undefined;
  readonly completionCancellation?: { readonly reason: unknown } | undefined;
  readonly operationFailure?: OwnedRegularFileOperationFailure | undefined;
  readonly retainedClose?: unknown;
}

export class RegularFileCleanupFailure<Value = unknown> extends Error {
  readonly path: string;
  readonly owner: OwnedFileHandle;
  readonly outcome: RegularFileOperationOutcome<Value>;
  readonly cleanupCause: unknown;
  readonly retention: NonNullable<RegularFileCleanupFacts["retention"]>;
  readonly completionCancellation: { readonly reason: unknown } | undefined;
  readonly operationFailure: OwnedRegularFileOperationFailure | undefined;
  readonly retainedClose: unknown;

  constructor(facts: RegularFileCleanupFacts<Value>) {
    const {
      path,
      owner,
      outcome,
      cleanupCause,
      retention = { kind: "not_requested" },
      completionCancellation,
      operationFailure,
    } = facts;
    super(`Regular file cleanup failed for ${path}`, {
      cause: new AggregateError(
        [
          ...(outcome.kind === "failed" ? [outcome.cause] : []),
          cleanupCause,
          ...(retention.kind === "callback_threw" ? [retention.cause] : []),
        ],
        "File operation and cleanup failures",
      ),
    });
    this.name = "RegularFileCleanupFailure";
    this.path = path;
    this.owner = owner;
    this.outcome = outcome;
    this.cleanupCause = cleanupCause;
    this.retention = retention;
    this.completionCancellation = completionCancellation;
    this.operationFailure = operationFailure;
    this.retainedClose = facts.retainedClose;
  }
}

export interface OwnedFileOperationOptions {
  readonly signal?: AbortSignal;
  readonly retainFailedClose?: (owner: OwnedFileHandle) => unknown;
}

export const regularFileCancellation = (
  cause: unknown,
): { readonly reason: unknown } | undefined => {
  if (
    cause instanceof RegularFileCleanupFailure &&
    cause.operationFailure !== undefined
  )
    return cause.outcome.kind === "completed"
      ? cause.completionCancellation
      : undefined;
  const primary =
    cause instanceof RegularFileCleanupFailure &&
    cause.outcome.kind === "failed"
      ? cause.outcome.cause
      : cause;
  if (
    primary instanceof RegularFileOperationCancelled ||
    primary instanceof RegularFileCancelled
  )
    return { reason: primary.reason };
  return cause instanceof RegularFileCleanupFailure &&
    cause.outcome.kind === "completed"
    ? cause.completionCancellation
    : undefined;
};

export interface OwnedRegularFileOptions extends OwnedFileOperationOptions {
  readonly symlinks?: "follow" | "reject";
  readonly openFile?: typeof open | undefined;
}

export const withOwnedRegularFile = async <Value>(
  path: string,
  options: OwnedRegularFileOptions,
  operation: (source: StableRegularFileDescriptor) => Promise<Value>,
): Promise<Value> => {
  const source = await openRegularFile(path, {
    symlinks: options.symlinks ?? "follow",
    signal: options.signal,
    openFile: options.openFile,
  }).catch((cause: unknown) => {
    if (!(cause instanceof RegularFileAdmissionFailure)) throw cause;
    const retention = retainOwner(options.retainFailedClose, cause.owner);
    throw new RegularFileCleanupFailure({
      path,
      owner: cause.owner,
      outcome: { kind: "failed", cause: cause.cause },
      cleanupCause: cause.cleanupCause,
      retention: retention.retention,
      retainedClose: retention.retainedClose,
    });
  });
  return withOwnedFileHandle(
    path,
    new OwnedFileHandle(source.handle),
    options,
    () => operation(source),
  );
};

export const withOwnedFileHandle = async <Value>(
  path: string,
  owner: OwnedFileHandle,
  options: OwnedFileOperationOptions,
  operation: (handle: FileHandle) => Promise<Value>,
): Promise<Value> => {
  const handle = owner.handle;
  let outcome: RegularFileOperationOutcome<Value>;
  try {
    assertRegularFileActive(options.signal);
    outcome = { kind: "completed", value: await operation(handle) };
  } catch (cause: unknown) {
    outcome = { kind: "failed", cause };
  }
  try {
    await owner.close();
  } catch (cleanupCause: unknown) {
    const operationFailure =
      outcome.kind === "failed" &&
      outcome.cause instanceof OwnedRegularFileOperationFailure
        ? outcome.cause
        : undefined;
    const retainedOutcome =
      operationFailure === undefined
        ? outcome
        : {
            kind: "failed" as const,
            cause: operationFailure.operationCause,
          };
    const completionCancellation =
      outcome.kind === "completed" && isAborted(options.signal)
        ? { reason: options.signal.reason }
        : undefined;
    const retention = retainOwner(options.retainFailedClose, owner);
    throw new RegularFileCleanupFailure({
      path,
      owner,
      outcome: retainedOutcome,
      cleanupCause,
      retention: retention.retention,
      retainedClose: retention.retainedClose,
      completionCancellation,
      operationFailure,
    });
  }
  if (outcome.kind === "failed") throw outcome.cause;
  if (isAborted(options.signal))
    throw new RegularFileCancelled(path, owner, {
      outcome,
      reason: options.signal.reason,
    });
  return outcome.value;
};

const retainOwner = (
  retain: OwnedRegularFileOptions["retainFailedClose"],
  owner: OwnedFileHandle,
): {
  readonly retention: RegularFileCleanupFailure["retention"];
  readonly retainedClose: unknown;
} => {
  if (retain === undefined)
    return { retention: { kind: "not_requested" }, retainedClose: undefined };
  try {
    return {
      retention: { kind: "callback_returned" },
      retainedClose: retain(owner),
    };
  } catch (cause: unknown) {
    return {
      retention: { kind: "callback_threw", cause },
      retainedClose: undefined,
    };
  }
};
