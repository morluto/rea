import {
  createEvidence,
  type Evidence,
  type EvidenceProvider,
} from "./evidence.js";
import { unknownTarget } from "./targetIdentity.js";
import type {
  DesktopApplication,
  InspectDesktopApplicationInput,
} from "./desktopApplication.js";

export const createDesktopApplicationEvidence = (
  input: InspectDesktopApplicationInput,
  report: DesktopApplication,
  provider: EvidenceProvider,
): Evidence =>
  createEvidence(unknownTarget("not-observed"), provider, {
    operation: "inspect_desktop_application",
    parameters: input,
    result: report,
    rawResult: null,
    confidence: "observed",
    limitations: report.limitations,
    locations: [{ kind: "artifact-path", path: input.path }],
  });
