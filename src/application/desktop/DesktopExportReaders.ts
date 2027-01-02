import {
  desktopViewPolicy,
  type DesktopViewPolicyInput,
} from "../../domain/desktop/desktopViewPolicy.js";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type { DesktopTaskReader } from "../../domain/desktop/appTask.js";
import { SCREEN_EXAMPLE_MAX_BYTES } from "../../domain/desktop/appTaskScreen.js";
import type { TaskFileView } from "../../domain/desktop/appTaskChecks.js";
import {
  versionAt,
  type DesktopStatePath,
  type StateEnds,
} from "../../domain/desktop/desktopState.js";
import type { HostIdentity } from "../../domain/desktop/hostIdentity.js";
import type { DesktopTaskReaderRunner } from "../../ports/DesktopTaskReader.js";
import {
  shippedSeedBytes,
  shippedSeedViews,
  type RetainedCopy,
} from "./DesktopExportFiles.js";
import {
  withRetainedContent,
  type RetainedContent,
} from "./DesktopRetainedContent.js";
import {
  readerViewsOfBytes,
  type ReaderFileBytes,
} from "./DesktopTaskReaders.js";
import type { DesktopExportRequest } from "./DesktopApplicationExport.js";

export interface ReaderSources {
  readonly capture: string;
  readonly viewPolicy?: DesktopViewPolicyInput | undefined;
  readonly copies: readonly RetainedCopy[];
  readonly files: ReadonlyMap<string, DesktopStatePath>;
  readonly ends: StateEnds;
  readonly identity: HostIdentity;
  readonly maxBytes: number;
  readonly signal: AbortSignal | undefined;
  readonly taskReader: DesktopTaskReaderRunner;
  readonly checkpoints: readonly string[];
  readonly screens: string | undefined;
}

const screenAt = async (
  sources: ReaderSources,
  at: "seed" | number,
): Promise<Buffer | "too-large" | undefined> => {
  const name = sources.checkpoints[at === "seed" ? sources.ends.seed : at];
  if (sources.screens === undefined || name === undefined) return undefined;
  const path = join(sources.screens, `${name}.jpg`);
  const found = await stat(path).catch(() => undefined);
  if (found?.isFile() !== true) return undefined;
  return found.size > SCREEN_EXAMPLE_MAX_BYTES ? "too-large" : readFile(path);
};

const readerFile = async (
  sources: ReaderSources,
  content: RetainedContent,
  file: string,
  at: "seed" | number,
): Promise<ReaderFileBytes> => {
  const { copies, files, checkpoints, identity, signal } = sources;
  if (at === "seed") {
    const copy = copies.find(({ seed }) => seed?.home === file);
    return copy === undefined
      ? { kind: "absent" }
      : {
          kind: "bytes",
          bytes: await shippedSeedBytes(content, copy, identity, signal),
        };
  }
  const path = files.get(file);
  const version = path === undefined ? undefined : versionAt(path, at);
  if (version?.present !== true) return { kind: "absent" };
  if (version.sha256 === null)
    return {
      kind: "error",
      error: `~/${file} was not retained at the ${checkpoints[at] ?? "end"} checkpoint, so there is nothing to read`,
    };
  const read = await content.read(version.sha256, signal);
  return read.ok
    ? { kind: "bytes", bytes: read.value }
    : {
        kind: "error",
        error: `the retained content of ~/${file} ${read.error}`,
      };
};

const exportReaderViews =
  (sources: ReaderSources) =>
  (
    readers: readonly DesktopTaskReader[],
    at: "seed" | number,
  ): Promise<ReadonlyMap<string, TaskFileView>> =>
    withRetainedContent(
      sources.capture,
      (content) =>
        readerViewsOfBytes(
          readers,
          (reader) => readerFile(sources, content, reader.file, at),
          (argv, timeoutS) =>
            sources.taskReader(argv, timeoutS, sources.signal),
          sources.signal,
        ),
      sources.maxBytes,
    );

export const taskReads = async (
  request: Pick<
    DesktopExportRequest,
    "capture" | "tasks" | "screens" | "viewPolicy"
  >,
  maxBytes: number,
  found: Omit<ReaderSources, "capture" | "screens" | "maxBytes" | "viewPolicy">,
) => {
  const sources = {
    ...found,
    capture: request.capture,
    screens: request.screens,
    viewPolicy: request.viewPolicy,
    maxBytes,
  };
  return readsOf(request.tasks.length, sources);
};

const readsOf = async (tasks: number, sources: ReaderSources) => ({
  seedViews:
    tasks === 0
      ? new Map<string, TaskFileView>()
      : await withRetainedContent(
          sources.capture,
          (content) =>
            shippedSeedViews(
              content,
              sources.copies,
              sources.identity,
              sources.signal,
              desktopViewPolicy(sources.viewPolicy),
            ),
          sources.maxBytes,
        ),
  readerViews: exportReaderViews(sources),
  screens: (at: "seed" | number) => screenAt(sources, at),
});
