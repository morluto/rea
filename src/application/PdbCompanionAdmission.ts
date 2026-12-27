import {
  DEFAULT_STATIC_READ_BYTES,
  maxFileBytesReadBudget,
} from "../domain/artifactReadBudget.js";
import type {
  PdbCompanion,
  PeCodeViewRecord,
} from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import {
  comparePdbIdentity,
  PDB_FILE_CEILING_BYTES,
  MAX_INSPECT_PDB_READ_BYTES,
} from "../domain/native/pdb.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { err, ok, type Result } from "../domain/result.js";
import { readPdbIdentity } from "../native/pdb/PdbIdentityReader.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  withStableArtifactHandle,
} from "../resources/index.js";
import type { DebugCompanionRejection } from "./DebugCompanionAdmission.js";

const PDB_FILE_NAME_BYTES = 255;
const PDB_HEADER_PREFIX_BYTES = 4096;

const reject = (
  reason: string,
  rejection: string,
  diagnostics: Readonly<Record<string, JsonValue>> = {},
): Result<never, DebugCompanionRejection> =>
  err({
    reason,
    remediationAction:
      "Select a PDB whose GUID and age equal the PE image's CodeView record, or omit pdb_path to analyze without it.",
    diagnostics: { rejection, ...diagnostics },
  });

export const stagedPdbFileName = (record: PeCodeViewRecord): string | null => {
  if (record.pdbFileName === null) return null;
  const name = record.pdbFileName.split(/[\\/]/u).at(-1) ?? "";
  return name.length === 0 ||
    name === "." ||
    name === ".." ||
    name.includes("\0") ||
    !name.toLowerCase().endsWith(".pdb") ||
    Buffer.byteLength(name) > PDB_FILE_NAME_BYTES
    ? null
    : name;
};

export const admitPdbCompanion = async (input: {
  readonly pdbPath: string;
  readonly codeView: PeCodeViewRecord | undefined;
  readonly resources?: ArtifactResourceScope;
  readonly signal?: AbortSignal;
}): Promise<Result<PdbCompanion, DebugCompanionRejection>> => {
  const { pdbPath, codeView, signal } = input;
  if (codeView === undefined)
    return reject(
      "pdb_path needs a PE image with a CodeView debug record, and this image has none",
      "no_codeview",
      { pdb_path: pdbPath },
    );
  if (codeView.guid === null)
    return reject(
      "pdb_path can be admitted only for a CodeView record with a GUID (RSDS); this image's record has none, so the PDB cannot be verified",
      "codeview_without_guid",
      { pdb_path: pdbPath },
    );
  const stagedName = stagedPdbFileName(codeView);
  if (stagedName === null)
    return reject(
      "The PE CodeView record does not name a .pdb file that can be staged as a plain file name",
      "unusable_pdb_name",
      { pdb_path: pdbPath },
    );
  const resources = input.resources ?? new ArtifactResourceScope();
  try {
    const pdb = await resources.run(
      () =>
        withStableArtifactHandle(
          pdbPath,
          PDB_FILE_CEILING_BYTES,
          {
            readBudget: maxFileBytesReadBudget(
              DEFAULT_STATIC_READ_BYTES,
              MAX_INSPECT_PDB_READ_BYTES,
            ),
            retainBytes: (size) => Math.min(size, PDB_HEADER_PREFIX_BYTES),
            signal,
            resourceScope: resources,
          },
          async (handle) => ({
            identity: await readPdbIdentity(handle),
            sha256: handle.sha256,
            bytes: handle.size,
          }),
        ),
      signal,
    );
    const { identity } = pdb;
    const comparison = comparePdbIdentity(
      { guid: identity.guid, age: identity.age, dbi_age: null },
      {
        guid: codeView.guid,
        age: codeView.age,
        pdb_path: { text: codeView.pdbFileName ?? stagedName },
      },
    );
    if (comparison.status !== "match")
      return reject(
        `pdb_path does not match the image: its ${comparison.differences.join(" and ")} ${comparison.differences.length === 1 ? "differs" : "differ"} from the PE CodeView record`,
        "identity_mismatch",
        {
          pdb_path: pdbPath,
          differences: [...comparison.differences],
          pdb_guid: identity.guid,
          pdb_age: identity.age,
          image_guid: codeView.guid,
          image_age: codeView.age,
        },
      );
    return ok({
      sourcePath: pdbPath,
      sha256: pdb.sha256,
      sizeBytes: pdb.bytes,
      guid: identity.guid,
      age: identity.age,
      stagedFileName: stagedName,
    });
  } catch (cause) {
    if (cause instanceof ParseFailureError)
      return reject(
        `pdb_path is not a readable MSF 7.00 PDB: ${cause.failure.detail}`,
        "unreadable_pdb",
        { pdb_path: pdbPath, failure_kind: cause.failure.kind },
      );
    if (
      cause instanceof ArtifactReaderFailure &&
      cause.cancellation === undefined &&
      cause.cleanup === undefined &&
      signal?.aborted !== true
    )
      return reject(
        `pdb_path could not be read: ${cause.message}`,
        "unreadable_pdb",
        { pdb_path: pdbPath, failure_kind: cause.reason },
      );
    throw cause;
  }
};
