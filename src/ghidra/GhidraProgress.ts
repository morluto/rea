import type {
  ProgressReporter,
  ProgressUpdate,
} from "../ports/ProgressReporter.js";
import type { GhidraPackedProgram } from "./GhidraCheckpoint.js";
import {
  type ArtifactResourceScope,
  withArtifactRegularFile,
} from "../resources/index.js";

const maximumLogTail = 32 * 1024;

export function parseGhidraProgress(line: string): ProgressUpdate | undefined {
  const prefix = line.match(
    /\bINFO\s+\((AnalysisProgressMonitor|AutoAnalysisManager|CallFixupAnalyzer|HeadlessAnalysisCheckpoint|HeadlessAnalyzer|FileByteProvider)\)\s+/u,
  );
  if (prefix?.index === undefined) return undefined;
  const message = line.slice(prefix.index + prefix[0].length).trim();
  const phase = message.startsWith("Import ")
    ? "ghidra_import"
    : /^(?:Published analysis checkpoint|Writing .*checkpoint|Restored pending analysis queue)/u.test(
          message,
        )
      ? "ghidra_checkpoint"
      : message.startsWith("Read ")
        ? "ghidra_input_read"
        : "ghidra_analysis";
  if (
    !/^(?:Read .* offset=0x|Import .* active for |.+ active for |Scheduler: |Protected range |Call fixup address scan: |Published analysis checkpoint |Writing .*checkpoint|Restored pending analysis queue |Auto-analysis ETA )/u.test(
      message,
    )
  )
    return undefined;
  const counts = message.match(
    /(?:\bphase |^Scheduler: |^Protected range |^Call fixup address scan: )(\d+)\/(\d+)/u,
  );
  const done = counts === null ? 0 : Number(counts[1]);
  const size = counts === null ? null : Number(counts[2]);
  const total =
    size !== null &&
    Number.isSafeInteger(size) &&
    Number.isSafeInteger(done) &&
    done <= size
      ? size
      : null;
  const reportedEta = message.match(
    /(?:phase ETA|input scan ETA|ETA from previous matching run:) (\d+(?:\.\d+)?)s/u,
  );
  const elapsed = reportedEta === null ? undefined : Number(reportedEta[1]);
  return {
    phase,
    completed: total === null ? 0 : done,
    total,
    message,
    ...(total === null
      ? {}
      : {
          pending: total - done,
          ...(total === 0 ? {} : { percent: (100 * done) / total }),
        }),
    ...(elapsed === undefined || !Number.isFinite(elapsed)
      ? {}
      : { etaSeconds: elapsed }),
  };
}

/** Poll a bounded suffix so long logs remain on disk and keep their complete evidence. */
export async function tailGhidraProgress(
  path: string,
  resources: ArtifactResourceScope,
  signal?: AbortSignal,
  options: { readonly preferCounted?: true } = {},
): Promise<ProgressUpdate | undefined> {
  return withArtifactRegularFile(
    path,
    resources,
    signal,
    async ({ handle, initial }) => {
      const offset = Math.max(0, initial.size - maximumLogTail);
      const buffer = Buffer.alloc(initial.size - offset);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      const lines = buffer
        .subarray(0, bytesRead)
        .toString("utf8")
        .split(/\r?\n/u);
      // A line that is still being written and an initial partial line lack a complete observation.
      lines.pop();
      if (offset !== 0) lines.shift();
      for (const line of lines.reverse()) {
        const result = parseGhidraProgress(line);
        if (
          result !== undefined &&
          (options.preferCounted !== true || result.total !== null)
        )
          return result;
      }
      return undefined;
    },
  );
}

/** Unknown startup work still carries the admitted run identity in queue mode. */
export const ghidraStartupHeartbeat = (
  elapsedSeconds: number,
  queueRunId?: string,
): ProgressUpdate => ({
  phase: "ghidra_startup",
  completed: 0,
  total: null,
  message: `Waiting for Ghidra startup (${String(elapsedSeconds)}s elapsed); import, auto-analysis and bridge readiness may still be pending`,
  ...(queueRunId === undefined ? {} : { runId: queueRunId }),
});

/** Readiness receipts describe the startup boundary and the verified source it consumed. */
export async function reportGhidraQueueBoundary(
  progress: ProgressReporter,
  runId: string | undefined,
  event: "starting" | "ready",
  source?: GhidraPackedProgram,
): Promise<void> {
  const provenance =
    source === undefined
      ? "fresh_analysis"
      : source.queue === undefined
        ? "completed_cache"
        : "pending_queue";
  try {
    await progress.report(
      event === "starting"
        ? {
            phase: "ghidra_startup",
            completed: 0,
            total: null,
            message: "Starting Ghidra with persistent analysis checkpoints",
            ...(runId === undefined ? {} : { runId }),
          }
        : {
            phase: "ghidra_ready",
            completed: 1,
            total: 1,
            pending: 0,
            percent: 100,
            terminal: true,
            checkpointSource: provenance,
            message:
              source === undefined
                ? "Ghidra completed initial analysis and published a packed Program"
                : source.queue === undefined
                  ? "Ghidra restored a verified completed Program checkpoint"
                  : "Ghidra replayed the pending analysis queue and published a completed Program",
            ...(source === undefined
              ? {}
              : { checkpointSha256: source.sha256 }),
            ...(runId === undefined ? {} : { runId }),
          },
    );
  } catch {
    // Reporting cannot change the result of the analysis or its cache publication.
  }
}
