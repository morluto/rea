import type { ReadonlySchemaOutput } from "../formatMetadata/primitives.js";
import { createUsnMftCorrelator } from "./ntfsJournalCorrelation.js";
import type { ntfsJournalResultSchema } from "./ntfsJournalQuery.js";
import type { MftIndex } from "./ntfsMft.js";
import { readUsnJournal } from "./ntfsUsnJournal.js";

type TimelineRow = ReadonlySchemaOutput<
  typeof ntfsJournalResultSchema.shape.rows
>[number];

export interface NtfsJournalTimeline {
  readonly rows: readonly TimelineRow[];
  readonly historyCompleteness: "unknown";
  /** First source offset left out of the delivery window. */
  readonly nextFileOffset: number | null;
  readonly mftLimitations: readonly string[];
}

/** Compose a bounded source-order page for an explicitly paired acquisition. */
export const composeNtfsJournalTimeline = (
  mft: MftIndex,
  journal: Buffer,
  window: { readonly startFileOffset: number; readonly maxRows: number },
  correlate = createUsnMftCorrelator(mft.records),
): NtfsJournalTimeline => {
  const rows: TimelineRow[] = [];
  let nextFileOffset: number | null = null;

  for (const result of readUsnJournal(journal, window.startFileOffset)) {
    const fileOffset = result.ok
      ? result.value.fileOffset
      : result.error.fileOffset;
    if (rows.length >= window.maxRows) {
      nextFileOffset = fileOffset;
      break;
    }
    if (!result.ok) {
      rows.push({ kind: "coverage", issue: result.error });
      continue;
    }

    const entry = result.value;
    const { extentSample, ...fields } = entry;
    rows.push({
      kind: "event",
      event: {
        ...fields,
        fileReference: entry.fileReference.toString(),
        parentReference: entry.parentReference.toString(),
        usn: entry.usn.toString(),
        timestampFileTime: entry.timestampFileTime?.toString() ?? null,
        ...(extentSample === undefined
          ? {}
          : {
              extentSample: extentSample.map((extent) => ({
                fileOffset: extent.fileOffset,
                offset: extent.offset.toString(),
                length: extent.length.toString(),
              })),
            }),
        mft: correlate(entry),
      },
    });
  }

  return {
    rows,
    historyCompleteness: "unknown",
    nextFileOffset,
    mftLimitations: mft.limitations,
  };
};
