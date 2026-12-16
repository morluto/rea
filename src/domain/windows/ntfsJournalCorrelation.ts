import {
  hasVerifiedMftRecordIdentity,
  type MftIndex,
  type MftRecord,
} from "./ntfsMft.js";
import { decodeMftFileReference } from "./ntfsMftAttributes.js";
import { partitionPoint } from "../../kernel/partitionPoint.js";
import type { UsnRecord } from "./ntfsUsnJournal.js";

type RecordIdentity = Pick<
  MftRecord,
  "index" | "sequenceNumber" | "fileOffset"
>;

type CorrelatableRecord = RecordIdentity &
  Pick<
    MftRecord,
    | "baseRecordReference"
    | "declaredRecordNumber"
    | "recordNumberMatchesSlot"
    | "fixups"
    | "totalBytes"
    | "extentValid"
  >;
type JournalReferences = Pick<
  UsnRecord,
  "fileReference" | "parentReference"
> & { readonly referenceBytes?: 8 | 16 };

export type MftJournalMatch =
  | { readonly kind: "matched"; readonly record: RecordIdentity }
  | { readonly kind: "unresolved" | "ambiguous" };

export interface UsnMftMatches {
  readonly file: MftJournalMatch;
  readonly parent: MftJournalMatch;
}

const correlatable = (record: CorrelatableRecord): boolean =>
  record.baseRecordReference === null && hasVerifiedMftRecordIdentity(record);

const recordIdentity = (record: RecordIdentity): RecordIdentity => ({
  index: record.index,
  sequenceNumber: record.sequenceNumber,
  fileOffset: record.fileOffset,
});

const lookupMftSlot = (
  { records }: MftIndex,
  reference: bigint,
): MftJournalMatch => {
  const { recordNumber, sequenceNumber } = decodeMftFileReference(reference);
  const direct = records[recordNumber];
  const record =
    direct?.index === recordNumber
      ? direct
      : records[
          partitionPoint(
            records.length,
            (position) => records[position]!.index < recordNumber,
          )
        ];
  if (
    record?.index !== recordNumber ||
    record.sequenceNumber !== sequenceNumber ||
    !correlatable(record)
  )
    return { kind: "unresolved" };
  return { kind: "matched", record: recordIdentity(record) };
};

const indexReferences = (records: Iterable<CorrelatableRecord>) => {
  const byReference = new Map<bigint, RecordIdentity | null>();
  for (const record of records) {
    if (!correlatable(record)) continue;

    const reference =
      (BigInt(record.sequenceNumber) << 48n) | BigInt(record.index);
    byReference.set(
      reference,
      byReference.has(reference) ? null : recordIdentity(record),
    );
  }

  return (reference: bigint): MftJournalMatch => {
    const record = byReference.get(reference);
    if (record === undefined) return { kind: "unresolved" };
    if (record === null) return { kind: "ambiguous" };
    return { kind: "matched", record };
  };
};

export const createUsnMftCorrelator = (
  source: MftIndex | Iterable<CorrelatableRecord>,
): ((entry: JournalReferences) => UsnMftMatches) => {
  const lookup =
    Symbol.iterator in source
      ? indexReferences(source)
      : (reference: bigint) => lookupMftSlot(source, reference);
  return (entry) =>
    entry.referenceBytes === 16
      ? { file: { kind: "unresolved" }, parent: { kind: "unresolved" } }
      : {
          file: lookup(entry.fileReference),
          parent: lookup(entry.parentReference),
        };
};
