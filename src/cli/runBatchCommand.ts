import { mkdir, lstat, stat } from "node:fs/promises";
import { dirname, sep } from "node:path";
import {
  absoluteCallerPath,
  appendCallerPath,
} from "../filesystem/callerPath.js";
import { canonicalCallerPath } from "../filesystem/canonicalCallerPath.js";
import type { Logger } from "pino";
import {
  AnalysisInputError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { isDirectoryPathForm } from "../domain/artifactPathSyntax.js";
import { EvidenceFileError } from "../domain/evidenceErrors.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { isPathWithinRoot } from "../domain/localPath.js";
import { jsonParts } from "../domain/jsonSerialization.js";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";
import { ArtifactResourceScope, writeTextParts } from "../resources/index.js";
import { CliOutcome, cliFailureOutcome } from "../cliLogging.js";
import {
  batchCallsSchema,
  parseBatchCalls,
  type BatchCall,
  type BatchRecord,
} from "./batchCalls.js";
import type { BatchOptions } from "./batchCommands.js";
import { parseCliJsonInput } from "./cliJsonInput.js";
import { withBatchResources, type OwnBatchResource } from "./batchResources.js";

export const runBatchCommand = async (input: {
  readonly path: string;
  readonly options: BatchOptions;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly logger: Logger;
  readonly signal: AbortSignal;
  readonly emit: (record: BatchRecord) => Promise<void>;
}): Promise<CliOutcome> => {
  const { path, options, signal } = input;
  const value = await parseCliJsonInput(path, "batch", signal, {
    snapshot: true,
    source: "file-or-stdin",
  });
  if (!value.ok) return cliFailureOutcome(value.error);
  const parsed = parseBatchCalls(value.value);
  if (!parsed.success)
    throw analysisInputErrorFromIssues(
      "batch",
      parsed.error.issues,
      value.value,
      { schema: batchCallsSchema },
    );
  const calls = parsed.data;
  if (options.target !== undefined)
    calls.unshift({
      id: "batch-open",
      tool: "open_binary",
      arguments: {
        path: absoluteCallerPath(options.target),
        ...(options.provider === undefined
          ? {}
          : { provider_id: options.provider }),
      },
    });
  const directory =
    options.out === undefined ? undefined : absoluteCallerPath(options.out);
  if (
    options.snapshot !== undefined &&
    isDirectoryPathForm(options.snapshot.replaceAll(sep, "/"))
  )
    throw new EvidenceFileError("write", "not-file", {
      path: options.snapshot,
    });
  const snapshot =
    options.snapshot === undefined
      ? undefined
      : absoluteCallerPath(options.snapshot);

  await preflightOutput(calls, directory, snapshot, signal);
  if (signal.aborted) throw cancelledBy("batch", signal);
  if (directory !== undefined) {
    try {
      await mkdir(directory, { recursive: true });
    } catch (cause: unknown) {
      throw new EvidenceFileError("write", "io", { path: directory, cause });
    }
  }
  if (calls.length === 0 && snapshot === undefined)
    return new CliOutcome({ failed: false });
  const { runBatchSession } = await import("./batchSession.js");
  const result = await withBatchResources(signal, async (own) => {
    const emit =
      directory === undefined
        ? input.emit
        : filePublisher(directory, signal, own);
    return runBatchSession({
      ...input,
      calls,
      options: { ...options, snapshot },
      own,
      emit,
    });
  });
  if (!result.ok) return cliFailureOutcome(result.error);
  return new CliOutcome(
    { failed: result.value },
    result.value ? { kind: "command" } : undefined,
  );
};

const resultPath = (directory: string, id: BatchCall["id"]) =>
  appendCallerPath(directory, `${String(id)}.json`);

const filePublisher = (
  directory: string,
  signal: AbortSignal,
  own: OwnBatchResource,
) => {
  const files = new ArtifactResourceScope();
  own(directory, () => files.close());
  return async (record: BatchRecord) => {
    const written = await writeTextParts(
      jsonParts(record),
      resultPath(directory, record.id),
      false,
      files,
      { signal, operation: "batch" },
    );
    if (!written.ok) throw written.error;
  };
};

const requireUnused = async (path: string) => {
  try {
    await lstat(path);
  } catch (cause: unknown) {
    if (reportedSystemCode(cause) === "ENOENT") return;
    throw new EvidenceFileError("write", "io", { path, cause });
  }
  throw new EvidenceFileError("write", "exists", { path });
};

const destination = async (path: string) => {
  try {
    return await canonicalCallerPath(path);
  } catch (cause: unknown) {
    throw new EvidenceFileError("write", "io", { path, cause });
  }
};

const preflightSnapshot = async (
  path: string,
  directory: string | undefined,
) => {
  await requireUnused(path);
  const snapshot = await destination(path);
  const output =
    directory === undefined ? undefined : await destination(directory);
  if (
    output !== undefined &&
    isPathWithinRoot(snapshot.toLowerCase(), output.toLowerCase())
  )
    throw new AnalysisInputError("batch", {
      userMessage: "Snapshot and output directory paths must be distinct.",
    });
  const parent = dirname(snapshot);
  if (output === undefined || !isPathWithinRoot(parent, output)) {
    const info = await stat(parent).catch((cause: unknown) => {
      throw new EvidenceFileError(
        "write",
        reportedSystemCode(cause) === "ENOENT" ? "missing" : "io",
        { path, cause },
      );
    });
    if (!info.isDirectory())
      throw new EvidenceFileError("write", "missing", { path });
  }
  return output === undefined
    ? undefined
    : { directory: output.toLowerCase(), snapshot: snapshot.toLowerCase() };
};

const preflightOutput = async (
  calls: readonly BatchCall[],
  directory: string | undefined,
  snapshot: string | undefined,
  signal: AbortSignal,
): Promise<void> => {
  const paired =
    snapshot === undefined
      ? undefined
      : await preflightSnapshot(snapshot, directory);
  const seen = new Set<string | number>();
  const filenames = new Set<string>();
  for (const call of calls) {
    if (signal.aborted) throw cancelledBy("batch", signal);
    if (seen.has(call.id))
      throw new AnalysisInputError("batch", {
        userMessage:
          "Batch call IDs must be unique, including batch-open when --target is used.",
      });
    seen.add(call.id);
    if (directory !== undefined) {
      const id = String(call.id);
      if (
        !/^[A-Za-z0-9_.-]+$/u.test(id) ||
        id.endsWith(".") ||
        id.length + ".json".length > 255 ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(id) ||
        filenames.has(id.toLowerCase())
      )
        throw new AnalysisInputError("batch", {
          userMessage:
            "File-output IDs must be unique portable basenames, including on case-insensitive filesystems.",
        });
      filenames.add(id.toLowerCase());
      if (
        paired !== undefined &&
        isPathWithinRoot(
          resultPath(paired.directory, id.toLowerCase()),
          paired.snapshot,
        )
      )
        throw new AnalysisInputError("batch", {
          userMessage: "Snapshot and per-call result paths must be distinct.",
        });

      await requireUnused(resultPath(directory, id));
    }
  }
};
