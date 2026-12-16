import { BINARY_ARCHITECTURES } from "../binaryTargetTypes.js";
import { elfArchitecture } from "../elfFixedHeader.js";
import {
  createEvidence,
  type Evidence,
  type EvidenceProvider,
} from "../evidence.js";
import type { ElfDebugLink, InspectElfDebugLinkInput } from "./elfDebugLink.js";

export type ElfDebugLinkRange = {
  readonly offset: number;
  readonly bytes: number;
};

export const elfDebugLinkRanges = (report: ElfDebugLink): ElfDebugLinkRange[] =>
  [
    report.debuglink.location,
    report.debugaltlink.location,
    report.debugdata.location,
  ].filter((range): range is ElfDebugLinkRange => range !== null);

export const createElfDebugLinkEvidence = (
  report: ElfDebugLink,
  provider: EvidenceProvider,
  parameters: Partial<InspectElfDebugLinkInput>,
): Evidence => {
  const architecture = BINARY_ARCHITECTURES.find(
    (supported) => supported === elfArchitecture(report.machine),
  );
  return createEvidence(
    {
      path: report.artifact.path,
      format: "elf",
      sha256: report.artifact.sha256,
      ...(architecture === undefined ? {} : { architecture }),
    },
    provider,
    {
      operation: "inspect_elf_debug_link",
      parameters,
      result: report,
      confidence: "observed",
      limitations: report.limitations,
      locations: [
        { kind: "artifact-path" as const, path: report.artifact.path },
        ...(report.candidate === null
          ? []
          : [{ kind: "artifact-path" as const, path: report.candidate.path }]),
        ...elfDebugLinkRanges(report).map((range) => ({
          kind: "file-offset-range" as const,
          start: range.offset,
          end: range.offset + range.bytes,
        })),
      ],
    },
  );
};
