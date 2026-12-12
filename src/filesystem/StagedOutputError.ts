import { AdmissionError } from "../kernel/AdmissionError.js";

const STAGED_OUTPUT_CODES = [
  "handle_already_owned",
  "identity_unverified",
  "identity_changed",
  "file_disappeared",
  "unexpected_entries",
  "directory_unverified",
  "directory_identity_changed",
] as const;

export type StagedOutputCode = (typeof STAGED_OUTPUT_CODES)[number];

/** Owned staged-output admission failure. `code` is the stable identity. */
export class StagedOutputError extends AdmissionError<StagedOutputCode> {
  readonly _tag = "StagedOutputError";
  override name = this._tag;
}
