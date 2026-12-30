import { createEvidence } from "../../src/domain/evidence.js";
import { createEvidenceBundle } from "../../src/domain/evidenceBundle.js";
import { unknownTarget } from "../../src/domain/targetIdentity.js";
import {
  createResidualUnknown,
  updateResidualUnknown,
} from "../../src/domain/residualUnknown.js";

export const revisionBundle = () => {
  const records = ["open", "investigate"].map((operation) =>
    createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      { operation, parameters: {}, result: { observed: operation } },
    ),
  );
  const [opened, investigated] = records;
  if (opened === undefined || investigated === undefined)
    throw new Error("Missing mutation Evidence");
  const details = {
    severity: "high" as const,
    supporting_evidence_ids: [],
    contradicting_evidence_ids: [],
    required_authority: null,
    required_confidence: "observed" as const,
    required_environment: null,
    recommended_probes: [],
    relationships: [],
  };
  const initial = createResidualUnknown(
    { question: "How is this input handled?", domain: "protocol", ...details },
    opened.evidence_id,
    null,
  );
  const revised = updateResidualUnknown(
    initial,
    {
      unknown_id: initial.unknown_id,
      expected_revision: initial.revision,
      status: "investigating",
      ...details,
      resolution: null,
    },
    investigated.evidence_id,
  );
  return createEvidenceBundle(records, [initial, revised]);
};

export const hostileText =
  '</ScRiPt><img src="https://invalid.test" onerror="alert(1)"> & 🧭';
export const htmlBundle = (rawResult: string | null = null) => {
  const history = revisionBundle();
  const [source] = history.records;
  if (!source) throw new Error("Missing linked record");
  const derived = createEvidence(
    { path: "data/example.json", format: "file", sha256: "1".repeat(64) },
    { id: "reader", name: "Example reader", version: null },
    {
      operation: "summarize",
      confidence: "derived",
      parameters: {},
      result: { label: hostileText },
      rawResult,
      limitations: ["Only one file"],
      evidenceLinks: [source.evidence_id, "ev_" + "a".repeat(64)],
    },
  );
  return createEvidenceBundle([...history.records, derived], history.unknowns);
};

export const paginatedHtmlBundle = () => {
  const bundle = htmlBundle();
  const extra = Array.from({ length: 25 }, (_, index) =>
    createEvidence(
      unknownTarget("not-observed"),
      { id: "sample", name: "Sample", version: null },
      { operation: "read", parameters: { index }, result: index },
    ),
  );
  return createEvidenceBundle([...bundle.records, ...extra], bundle.unknowns);
};
