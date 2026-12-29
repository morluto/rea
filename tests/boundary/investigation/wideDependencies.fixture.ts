import assert from "node:assert/strict";

import { EvidenceLedger } from "../../../src/application/investigation/EvidenceLedger.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import {
  createEvidenceBundle,
  evidenceBundleForTarget,
  parseEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import {
  createResidualUnknown,
  recordUnknownInputSchema,
} from "../../../src/domain/residualUnknown.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";

const provider = { id: "fixture", name: "Fixture", version: "1" };
const mutation = (label: string) =>
  createEvidence(unknownTarget("not-observed"), provider, {
    predicateType: "rea.residual-unknown-mutation",
    operation: "record_unknown",
    parameters: {},
    result: { label },
  });
const unknown = (
  question: string,
  evidenceId: string,
  scope: string | null,
  dependency?: string,
) =>
  createResidualUnknown(
    recordUnknownInputSchema.parse({
      question,
      severity: "medium",
      domain: "wide-dependencies",
      required_authority: null,
      required_confidence: "derived",
      required_environment: null,
      recommended_probes: [],
      relationships:
        dependency === undefined
          ? []
          : [{ type: "depends-on", unknown_id: dependency }],
    }),
    evidenceId,
    scope,
  );

const dependents = 30_000;
assert.throws(
  () => [0].push(...Array.from({ length: dependents }, () => 0)),
  RangeError,
  "The fixture must exceed V8's call argument capacity",
);
const target = "a".repeat(64);
const [rootEvidence, middleEvidence] = [mutation("root"), mutation("middle")];
const root = unknown("Foreign root", rootEvidence.evidence_id, "b".repeat(64));
const middle = unknown(
  "Target middle",
  middleEvidence.evidence_id,
  target,
  root.unknown_id,
);
const children = Array.from({ length: dependents }, (_, index) =>
  unknown(
    `Target child ${String(index)}`,
    middleEvidence.evidence_id,
    target,
    middle.unknown_id,
  ),
);
const independent = unknown("Independent", middleEvidence.evidence_id, target);
const wide = parseEvidenceBundle(
  createEvidenceBundle(
    [rootEvidence, middleEvidence],
    [root, middle, independent, ...children],
  ),
);
assert.equal(wide.unknowns.length, dependents + 3);
assert.deepEqual(
  evidenceBundleForTarget(wide, target),
  createEvidenceBundle([middleEvidence], [independent]),
);

const depth = 2_500;
const records = Array.from({ length: depth }, (_, index) =>
  mutation(`chain-${String(index)}`),
);
const links: ReturnType<typeof unknown>[] = [];
for (const [index, record] of records.entries())
  links.push(
    unknown(
      `Chain item ${String(index)}`,
      record.evidence_id,
      null,
      links.at(-1)?.unknown_id,
    ),
  );
const deep = createEvidenceBundle(records, links);
const ledger = new EvidenceLedger();
assert.deepEqual(ledger.import(deep), {
  ok: true,
  value: {
    recordsAdded: depth,
    unknownsAdded: depth,
    changed: true,
    replacements: [],
  },
});
assert.deepEqual(ledger.export(), deep);
