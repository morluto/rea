import { setImmediate } from "node:timers/promises";
import { z } from "zod";

import {
  prepareOwnedSnapshotEntry,
  parsePreparedAnalysisSnapshotSteps,
  type PreparedSnapshotEntry,
  serializeAnalysisSnapshotParts,
  type AnalysisSnapshot,
} from "../../domain/analysisSnapshot.js";
import {
  EvidenceFileError,
  EvidenceIntegrityError,
  type EvidencePublicationRecovery,
} from "../../domain/evidenceErrors.js";
import { err, ok, type Result } from "../../domain/result.js";
import { describeValidationFailure } from "../../domain/validationFailure.js";
import { validationIssueOptions } from "../../domain/evidenceValidation.js";
import { isUnsupportedEvidenceFormat } from "../../domain/evidenceFormat.js";
import type { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import {
  AnalysisCancelledError,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import { readJsonObjectMembersFile } from "../JsonFiles.js";
import {
  writeTextParts,
  type ArtifactResourceScope,
  type TextFileOverwrite,
  type TextWriteCancellation,
} from "../../resources/index.js";
import type { JsonObjectMemberReader } from "../JsonInputFile.js";

type SnapshotFailure = EvidenceFileError | EvidenceIntegrityError;

export const readAnalysisSnapshot = async (
  path: string,
  signal?: AbortSignal,
  resources?: ArtifactResourceScope,
  operation = "open_binary",
): Promise<
  Result<
    AnalysisSnapshot,
    SnapshotFailure | AnalysisResourceConstraintError | AnalysisCancelledError
  >
> => {
  const entries = snapshotEntryReader("provider");
  const workflows = snapshotEntryReader("workflow");
  const header: Record<string, unknown> = {};
  const metadata = new Map<string, JsonObjectMemberReader>(
    ["target", "binding", "evidence_bundle"].map((name) => [
      name,
      {
        mode: "value",
        begin: () => {
          delete header[name];
        },
        accept: (value) => {
          header[name] = value;
        },
        reject: (cause) => {
          throw cause;
        },
      },
    ]),
  );
  try {
    const loaded = await readJsonObjectMembersFile(
      path,
      [
        new Map([
          ["entries", entries.reader],
          ["workflow_entries", workflows.reader],
        ]),
        metadata,
      ],
      signal,
      resources,
      operation,
      { combineScans: true },
    );
    if (!loaded.ok) return loaded;
    signal?.throwIfAborted();
    const steps = parsePreparedAnalysisSnapshotSteps(
      header,
      entries.finish(),
      workflows.finish(),
      signal !== undefined,
    );
    try {
      let step = steps.next();
      while (!step.done) {
        await dispatchQueuedInterrupts();
        signal?.throwIfAborted();
        step = steps.next();
      }
      await setImmediate();
      signal?.throwIfAborted();
      return ok(step.value);
    } finally {
      steps.return(undefined as never);
    }
  } catch (cause: unknown) {
    if (signal?.aborted === true) return err(cancelledBy(operation, signal));
    return err(snapshotValidationError(cause));
  }
};

const locateEntryFailure = (
  cause: unknown,
  collection: string,
  index: number,
): unknown =>
  cause instanceof z.ZodError
    ? new z.ZodError(
        cause.issues.map((issue) => ({
          ...issue,
          path: [collection, index, ...issue.path],
        })),
      )
    : cause;

const snapshotEntryReader = (kind: "provider" | "workflow") => {
  const collection = kind === "provider" ? "entries" : "workflow_entries";
  let seen = false;
  let entries: PreparedSnapshotEntry[] = [];
  let failure: { readonly cause: unknown } | undefined;
  const reader: JsonObjectMemberReader = {
    mode: "array",
    begin: () => {
      seen = true;
      entries = [];
      failure = undefined;
    },
    accept: (value) => {
      if (failure !== undefined) return;
      try {
        entries.push(prepareOwnedSnapshotEntry(value, kind));
      } catch (cause: unknown) {
        throw locateEntryFailure(cause, collection, entries.length);
      }
    },
    reject: (cause) => {
      failure ??= { cause };
    },
  };
  return {
    reader,
    finish: (): PreparedSnapshotEntry[] => {
      if (!seen)
        throw new TypeError(`Analysis snapshot ${collection} is missing`);
      if (failure !== undefined) throw failure.cause;
      return entries;
    },
  };
};

export const writeAnalysisSnapshot = async (
  snapshot: AnalysisSnapshot,
  path: string,
  overwrite: TextFileOverwrite,
  resources: ArtifactResourceScope,
  options: {
    readonly recovery?: EvidencePublicationRecovery;
    readonly cancellation?: TextWriteCancellation | undefined;
  } = {},
): Promise<
  Result<
    { readonly path: string; readonly bytes: number },
    SnapshotFailure | AnalysisCancelledError
  >
> => {
  let encoded: Iterable<string>;
  try {
    encoded = serializeAnalysisSnapshotParts(snapshot);
  } catch (cause: unknown) {
    return err(snapshotValidationError(cause));
  }
  return writeTextParts(
    encoded,
    path,
    overwrite,
    resources,
    options.cancellation,
    options.recovery,
  );
};

const snapshotValidationError = (cause: unknown): EvidenceIntegrityError => {
  const message =
    cause instanceof z.ZodError
      ? `Analysis snapshot validation failed ${describeValidationFailure(cause)}`
      : cause instanceof TypeError || isUnsupportedEvidenceFormat(cause)
        ? cause.message
        : "Analysis snapshot validation failed";
  return new EvidenceIntegrityError(message, {
    cause,
    ...validationIssueOptions(cause, []),
  });
};
