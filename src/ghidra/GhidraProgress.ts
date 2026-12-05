import type { ProgressUpdate } from "../ports/ProgressReporter.js";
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
        if (result !== undefined) return result;
      }
      return undefined;
    },
  );
}
