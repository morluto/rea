import { inspectPeCodeViewFromReader } from "../../domain/binaryTarget.js";
import type { PeCodeViewRecord } from "../../domain/binaryTargetTypes.js";
import { observeMzWindowsHeader } from "../../domain/dosMz.js";
import {
  comparePdbIdentity,
  pdbMatchLimitations,
  type Pdb,
  type PdbPeMatch,
  type PdbPeSide,
} from "../../domain/native/pdb.js";
import {
  peImageRangeReader,
  readPeImageFromReader,
} from "../../domain/native/peImage.js";
import {
  assertArtifactReadActive,
  type StableArtifactHandle,
} from "../../resources/index.js";

export type PdbPeObservation = PdbPeSide & { readonly undecodable: boolean };

const codeViewFacts = (
  record: PeCodeViewRecord,
): NonNullable<PdbPeSide["codeview"]> => ({
  guid: record.guid,
  age: record.age,
  pdb_path:
    record.pdbPath === null
      ? { text: null, bytes_hex: record.pdbPathBytesHex }
      : { text: record.pdbPath },
});

export const readPdbPeSide = async (
  handle: StableArtifactHandle,
  path: string,
  signal?: AbortSignal,
): Promise<PdbPeObservation> => {
  const image = await readPeImageFromReader(handle, "headers");
  assertArtifactReadActive(signal);
  const header = observeMzWindowsHeader(handle.prefix, handle.size);
  const inspected =
    "offset" in header
      ? await inspectPeCodeViewFromReader(
          { size: handle.size, readRange: peImageRangeReader(handle) },
          header.offset,
        )
      : undefined;
  const record = inspected?.ok === true ? inspected.value : undefined;
  return {
    artifact: { path, sha256: handle.sha256, bytes: handle.size },
    machine: image.pe_machine,
    codeview: record === undefined ? null : codeViewFacts(record),
    undecodable: inspected?.ok !== true,
  };
};

const pdbSide = ({ identity, dbi }: Pdb): PdbPeMatch["pdb"] => ({
  guid: identity.guid,
  age: identity.age,
  dbi_age: dbi?.age ?? null,
});

const withMatch = (report: Pdb, match: PdbPeMatch): Pdb => ({
  ...report,
  pe_match: match,
  limitations: [...report.limitations, ...pdbMatchLimitations(match)],
});

export const matchPdbToPe = (
  report: Pdb,
  { undecodable, ...pe }: PdbPeObservation,
): Pdb => {
  const pdb = pdbSide(report);
  return withMatch(report, {
    ...(undecodable
      ? {
          status: "not_comparable",
          reason: "codeview_undecodable",
          differences: [],
        }
      : comparePdbIdentity(pdb, pe.codeview)),
    pdb,
    pe,
  });
};

export const withUnreadPe = (report: Pdb): Pdb =>
  withMatch(report, {
    status: "not_comparable",
    reason: "pe_not_read",
    differences: [],
    pdb: pdbSide(report),
    pe: null,
  });
