import { expect, it } from "vitest";

import { createUsnMftCorrelator } from "./ntfsJournalCorrelation.js";
import { parseMftIndex } from "./ntfsMft.js";
import { emptyJournalMftRecord } from "../../../tests/fixtures/ntfsMftExtension.js";

const baseRecord = {
  index: 7,
  sequenceNumber: 2,
  fileOffset: 7168,
  totalBytes: 1024,
  extentValid: true,
  baseRecordReference: null,
  declaredRecordNumber: 7,
  recordNumberMatchesSlot: true,
  fixups: {
    sequenceNumber: 5,
    entries: 3,
    verifiedSectors: 2,
    coveredSectors: 2,
    mismatchSector: null,
    malformed: false,
  },
};

it("resolves physical slots across gaps in a parsed MFT", () => {
  const present = emptyJournalMftRecord(2);
  present.writeUInt32LE(2, 44);
  const contradictory = emptyJournalMftRecord(2);
  contradictory.writeUInt32LE(2, 44);
  const parsed = parseMftIndex(
    Buffer.concat([
      emptyJournalMftRecord(1),
      Buffer.alloc(1024),
      present,
      contradictory,
    ]),
    0,
    0,
  );
  if (!parsed.ok) throw new Error(parsed.error.message);
  const correlate = createUsnMftCorrelator(parsed.value);
  expect(
    correlate({
      fileReference: 0x0002_0000_0000_0002n,
      parentReference: 0x0001_0000_0000_0000n,
    }),
  ).toEqual({
    file: {
      kind: "matched",
      record: { index: 2, sequenceNumber: 2, fileOffset: 2048 },
    },
    parent: {
      kind: "matched",
      record: { index: 0, sequenceNumber: 1, fileOffset: 0 },
    },
  });
  expect(
    correlate({
      fileReference: 0x0002_0000_0000_0003n,
      parentReference: 0x0002_0000_0000_0001n,
    }),
  ).toEqual({ file: { kind: "unresolved" }, parent: { kind: "unresolved" } });
});

it("keeps a reused record number unresolved while resolving a full parent reference", () => {
  const correlate = createUsnMftCorrelator([baseRecord]);
  expect(
    correlate({
      fileReference: 0x0001_0000_0000_0007n,
      parentReference: 0x0002_0000_0000_0007n,
    }),
  ).toEqual({
    file: { kind: "unresolved" },
    parent: {
      kind: "matched",
      record: { index: 7, sequenceNumber: 2, fileOffset: 7168 },
    },
  });
});

it("uses the MFT decoder's record identity verdict", () => {
  const correlate = createUsnMftCorrelator([
    {
      ...baseRecord,
      declaredRecordNumber: 0,
      recordNumberMatchesSlot: false,
    },
  ]);
  expect(
    correlate({
      fileReference: 0x0002_0000_0000_0007n,
      parentReference: 0n,
    }).file,
  ).toEqual({ kind: "unresolved" });
});

it("leaves unused zero-sequence records unresolved", () => {
  const correlate = createUsnMftCorrelator([
    { ...baseRecord, sequenceNumber: 0 },
  ]);
  expect(correlate({ fileReference: 7n, parentReference: 7n })).toEqual({
    file: { kind: "unresolved" },
    parent: { kind: "unresolved" },
  });
});

it("keeps duplicates ambiguous and skips extensions and unverified records", () => {
  const correlate = createUsnMftCorrelator([
    baseRecord,
    { ...baseRecord, fileOffset: 8192 },
    {
      ...baseRecord,
      index: 9,
      declaredRecordNumber: 9,
      baseRecordReference: { recordNumber: 7, sequenceNumber: 2 },
    },
    {
      ...baseRecord,
      index: 9,
      declaredRecordNumber: 9,
      fixups: { ...baseRecord.fixups, verifiedSectors: 1, mismatchSector: 1 },
    },
  ]);
  const correlateContradictory = createUsnMftCorrelator([
    { ...baseRecord, extentValid: false },
  ]);
  expect(
    correlateContradictory({
      fileReference: 0x0002_0000_0000_0007n,
      parentReference: 0n,
    }).file,
  ).toEqual({ kind: "unresolved" });
  expect(
    correlate({
      fileReference: 0x0002_0000_0000_0007n,
      parentReference: 0x0002_0000_0000_0009n,
    }),
  ).toEqual({ file: { kind: "ambiguous" }, parent: { kind: "unresolved" } });
});

it("leaves opaque 128-bit IDs unresolved even when their numeric value resembles a 64-bit MFT reference", () => {
  const correlate = createUsnMftCorrelator([baseRecord]);
  expect(
    correlate({
      fileReference: 0x0002_0000_0000_0007n,
      parentReference: 0x0002_0000_0000_0007n,
      referenceBytes: 16,
    }),
  ).toEqual({
    file: { kind: "unresolved" },
    parent: { kind: "unresolved" },
  });
});
