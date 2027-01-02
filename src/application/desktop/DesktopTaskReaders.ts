import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DesktopTaskReader } from "../../domain/desktop/appTask.js";
import type { TaskFileView } from "../../domain/desktop/appTaskChecks.js";
import { cancelledBy, carriedReason } from "../../domain/analysisErrorCore.js";
import {
  AbortedWait,
  waitForAbortable,
} from "../../process/AbortablePromise.js";
import { processWorkerCleanup } from "../../process/OwnedWorkerRuntime.js";
import { readCompletedCommandAnswer } from "../../process/readCompletedCommandAnswer.js";
import {
  readerFailure,
  retainReaderCleanup,
} from "./DesktopTaskReaderCleanup.js";
import {
  READER_RUNNER_SLACK_S,
  readerAnswerView,
  readerCommand,
  readerTimeout,
  type ReaderCommandResult,
} from "../../domain/desktop/appTaskReaders.js";

const OPERATION = "export_desktop_application";

export type ReaderCommandRun = (
  argv: readonly string[],
  timeoutS: number,
) => Promise<ReaderCommandResult>;

export type ReaderFileBytes =
  | { readonly kind: "absent" }
  | { readonly kind: "error"; readonly error: string }
  | { readonly kind: "bytes"; readonly bytes: Buffer };

export const readerViewsOfBytes = async (
  readers: readonly DesktopTaskReader[],
  bytesOf: (reader: DesktopTaskReader) => Promise<ReaderFileBytes>,
  run: ReaderCommandRun,
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, TaskFileView>> => {
  const views = new Map<string, TaskFileView>();
  if (readers.length > 0) {
    const waited = await waitForAbortable(processWorkerCleanup.retry(), signal);
    if (waited instanceof AbortedWait)
      throw cancelledBy(OPERATION, carriedReason(waited.carried));
  }
  const absent: string[] = [];
  for (const reader of readers) {
    let file: ReaderFileBytes;
    try {
      file = await bytesOf(reader);
    } catch (cause: unknown) {
      throw readerFailure(cause, { views, absent });
    }
    if (file.kind === "absent") {
      absent.push(reader.id);
      continue;
    }
    if (file.kind === "error") {
      views.set(reader.id, { format: null, view: null, error: file.error });
      continue;
    }
    const folder = await mkdtemp(join(tmpdir(), "rea-")).catch(
      (cause: unknown) => {
        throw readerFailure(cause, { views, absent });
      },
    );
    let failure: { readonly cause: unknown } | undefined;
    try {
      const path = join(folder, "source");
      await writeFile(path, file.bytes);
      const result = await run(
        readerCommand(reader, path, folder),
        readerTimeout(reader) + READER_RUNNER_SLACK_S,
      );
      if (result.exit_code !== 0 || result.timed_out)
        throw new Error(
          `REA's reader runner for ${reader.id} ${result.timed_out ? "timed out" : `exited ${String(result.exit_code)}`}: ${result.stderr.slice(-1024) || result.stdout.slice(-1024)}`,
        );
      const view = readerAnswerView(result.stdout);
      if (view === undefined) absent.push(reader.id);
      else views.set(reader.id, view);
    } catch (cause: unknown) {
      failure = { cause };
      const completed = readCompletedCommandAnswer(cause, (stdout) => ({
        view: readerAnswerView(stdout),
      }));
      if (completed !== undefined) {
        if (completed.view === undefined) absent.push(reader.id);
        else views.set(reader.id, completed.view);
      }
    }
    const facts = { views, absent };
    const retained = retainReaderCleanup(folder, failure?.cause, facts);
    if (retained !== undefined) throw retained;
    try {
      await rm(folder, { recursive: true, force: true });
    } catch (cause: unknown) {
      throw retainReaderCleanup(folder, failure?.cause, facts, { cause });
    }
    if (failure !== undefined) throw readerFailure(failure.cause, facts);
  }
  return views;
};
