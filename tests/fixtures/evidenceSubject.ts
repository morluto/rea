import {
  evidenceSubject,
  evidenceSubjectDisplay,
  evidenceSubjectTarget,
  type Evidence,
  type EvidenceSubjectTarget,
} from "../../src/domain/evidence.js";
import { unknownTarget } from "../../src/domain/targetIdentity.js";

type EvidenceSubject = Evidence["subject"];

interface EvidenceSubjectChange {
  readonly sha256?: string;
  readonly format?: string;
  readonly architecture?: string | null;
}

export const changedEvidenceSubject = (
  subject: EvidenceSubject,
  change: EvidenceSubjectChange,
): EvidenceSubject =>
  ({
    ...subject,
    identity: { ...subject.identity, ...change },
  }) as EvidenceSubject;

export const displayedEvidenceSubject = (
  subject: EvidenceSubject,
  display: { readonly name?: string; readonly local_path?: string },
): EvidenceSubject => ({ ...subject, ...display }) as EvidenceSubject;

export const fileIdentity = (
  subject: EvidenceSubject | undefined,
): Extract<EvidenceSubject["identity"], { kind: "file" }> => {
  if (subject?.identity.kind !== "file")
    throw new Error("Expected an Evidence subject that names a file");
  return subject.identity;
};

export const fileSubjectDisplay = (
  subject: EvidenceSubject | undefined,
): { readonly name: string; readonly local_path: string } => {
  const display = evidenceSubjectDisplay({ subject });
  if (display === undefined)
    throw new Error("Expected an Evidence subject that names a file");
  return display;
};

export const fileSubjectTarget = (
  subject: EvidenceSubject | undefined,
): EvidenceSubjectTarget => {
  const target = evidenceSubjectTarget(subject);
  if (target === undefined)
    throw new Error("Expected an Evidence subject that names a file");
  const { name: _name, ...withoutName } = target;
  return withoutName;
};

export const fileSubjectArchitecture = (
  subject: EvidenceSubject | undefined,
): Pick<EvidenceSubjectTarget, "architecture"> => {
  const { architecture } = fileSubjectTarget(subject);
  return architecture === undefined ? {} : { architecture };
};

export const UNKNOWN_EVIDENCE_SUBJECT: EvidenceSubject = evidenceSubject(
  unknownTarget("not-observed"),
);
