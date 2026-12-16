import { setImmediate } from "node:timers/promises";
import { z } from "zod";

import type { ToolOperationName } from "../../contracts/toolContracts.js";
import {
  prepareSnapshotEntry,
  parsePreparedAnalysisSnapshot,
  type PreparedSnapshotEntry,
  serializeAnalysisSnapshot,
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
import { readJsonObjectMembersFile } from "../JsonFiles.js";
import {
  writeTextFile,
  type ArtifactResourceScope,
  type TextFileOverwrite,
} from "../../resources/index.js";
import type { JsonObjectMemberReader } from "../JsonInputFile.js";

type SnapshotFailure = EvidenceFileError | EvidenceIntegrityError;
const READ_OPERATION = "open_binary" as const satisfies ToolOperationName;

/** Read and validate an analysis snapshot from the caller's path. */
export const readAnalysisSnapshot = async (
  path: string,
  signal?: AbortSignal,
  resources?: ArtifactResourceScope,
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
      READ_OPERATION,
    );
    if (!loaded.ok) return loaded;
    signal?.throwIfAborted();
    const snapshot = parsePreparedAnalysisSnapshot(
      header,
      entries.finish(),
      workflows.finish(),
    );
    // Deliver queued cancellation before handing a complete cache to the session.
    await setImmediate();
    signal?.throwIfAborted();
    return ok(snapshot);
  } catch (cause: unknown) {
    if (signal?.aborted === true)
      return err(cancelledBy(READ_OPERATION, signal));
    return err(snapshotValidationError(cause));
  }
};

/** Locate an entry's schema issues within its snapshot collection. */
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
        entries.push(prepareSnapshotEntry(value, kind));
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

/** Atomically write a deterministic analysis snapshot to the caller's path. */
export const writeAnalysisSnapshot = async (
  snapshot: AnalysisSnapshot,
  path: string,
  overwrite: TextFileOverwrite,
  resources: ArtifactResourceScope,
  recovery?: EvidencePublicationRecovery,
): Promise<
  Result<{ readonly path: string; readonly bytes: number }, SnapshotFailure>
> => {
  let encoded: string;
  try {
    encoded = serializeAnalysisSnapshot(snapshot);
  } catch (cause: unknown) {
    return err(snapshotValidationError(cause));
  }
  return writeTextFile(encoded, path, overwrite, resources, recovery);
};

const snapshotValidationError = (cause: unknown): EvidenceIntegrityError => {
  // The Evidence format owner's refusal carries the recreate guidance.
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
