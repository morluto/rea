import { z } from "zod";

import {
  groupUnknownHistories,
  parseEvidenceBundle,
  parseImmutableEvidenceBundle,
  referencedEvidenceIds,
  type EvidenceBundle,
} from "./evidenceBundle.js";
import { AnalysisInputError } from "./analysisErrorCore.js";
import type { ResidualUnknown } from "./residualUnknown.js";
import { digestSchema, prefixedDigestSchema } from "./../domain/digests.js";
import { compareUtf16Strings, uniqueSorted } from "./canonicalOrdering.js";
import { comparisonStatusSchema } from "./comparisonStatus.js";
import { localPathStringSchema } from "./localPath.js";
import { digestCanonicalValue } from "./canonicalDigest.js";
import { canonicalJsonDigestSteps } from "./canonicalJsonDigestSteps.js";

const evidenceIdSchema = prefixedDigestSchema("ev");
const classificationSchema = z.enum([
  "added",
  "removed",
  "changed",
  "unknown",
  "history_advanced",
  "history_diverged",
]);

export const bundleComparisonInputSchema = z.strictObject({
  left_bundle_path: localPathStringSchema,
  right_bundle_path: localPathStringSchema,
  record_pairs: z
    .array(
      z.strictObject({
        left_evidence_id: evidenceIdSchema,
        right_evidence_id: evidenceIdSchema,
      }),
    )
    .default([]),
});

const bundleChangeSchema = z.object({
  entity: z.enum(["evidence", "residual_unknown"]),
  key: z.string().min(1),
  classification: classificationSchema,
  extended_side: z.enum(["left", "right"]).exactOptional(),
  conclusion_kind: z.enum([
    "observed_change",
    "contradiction",
    "unresolved_branch",
  ]),
  left_evidence_ids: z.array(evidenceIdSchema),
  right_evidence_ids: z.array(evidenceIdSchema),
  left_digest: digestSchema.nullable(),
  right_digest: digestSchema.nullable(),
  limitations: z.array(z.string()),
});

export const bundleComparisonResultSchema = z.object({
  status: comparisonStatusSchema,
  left_bundle_sha256: digestSchema,
  right_bundle_sha256: digestSchema,
  summary: z.object({
    records_unchanged: z.int().min(0),
    records_added: z.int().min(0),
    records_removed: z.int().min(0),
    records_changed: z.int().min(0),
    unknowns_unchanged: z.int().min(0),
    unknowns_added: z.int().min(0),
    unknowns_removed: z.int().min(0),
    unknowns_advanced: z.int().min(0),
    unknowns_diverged: z.int().min(0),
    unresolved: z.int().min(0),
  }),
  changes: z.array(bundleChangeSchema),
  limitations: z.array(z.string()),
});

export type BundleComparisonResult = z.infer<
  typeof bundleComparisonResultSchema
>;
type BundleChange = z.infer<typeof bundleChangeSchema>;
export type BundleRecordPair = z.infer<
  typeof bundleComparisonInputSchema
>["record_pairs"][number];

export const compareBundles = (
  leftInput: unknown,
  rightInput: unknown,
  recordPairs: readonly BundleRecordPair[] = [],
): BundleComparisonResult => {
  const left = parseEvidenceBundle(leftInput);
  const right = parseEvidenceBundle(rightInput);
  const leftDigest = digestCanonicalValue(left);
  const rightDigest = digestCanonicalValue(right);
  return compareParsedBundles(
    left,
    right,
    leftDigest,
    rightDigest,
    recordPairs,
  );
};

export function* compareImmutableBundleSteps(
  leftInput: EvidenceBundle,
  rightInput: EvidenceBundle,
  recordPairs: readonly BundleRecordPair[] = [],
): Generator<void, BundleComparisonResult> {
  const left = parseImmutableEvidenceBundle(leftInput);
  const right = parseImmutableEvidenceBundle(rightInput);
  const leftDigest = yield* canonicalJsonDigestSteps(left);
  const rightDigest = yield* canonicalJsonDigestSteps(right);
  return compareParsedBundles(
    left,
    right,
    leftDigest,
    rightDigest,
    recordPairs,
  );
}

const compareParsedBundles = (
  left: EvidenceBundle,
  right: EvidenceBundle,
  leftDigest: string,
  rightDigest: string,
  recordPairs: readonly BundleRecordPair[],
): BundleComparisonResult => {
  const recordResult = compareRecords(left, right, recordPairs);
  const unknownResult = compareUnknowns(left, right);
  const changes = [...recordResult.changes, ...unknownResult.changes].sort(
    (left, right) =>
      compareUtf16Strings(left.entity, right.entity) ||
      compareUtf16Strings(left.key, right.key),
  );
  const unresolved = changes.filter(
    ({ conclusion_kind: kind }) => kind !== "observed_change",
  ).length;
  return bundleComparisonResultSchema.parse({
    status:
      unresolved > 0 ? "unknown" : changes.length > 0 ? "changed" : "unchanged",
    left_bundle_sha256: leftDigest,
    right_bundle_sha256: rightDigest,
    summary: {
      ...recordResult.summary,
      ...unknownResult.summary,
      unresolved,
    },
    changes,
    limitations: changes.some(({ limitations }) => limitations.length > 0)
      ? [
          "EvidenceBundle has no inventory completeness marker; one-sided membership remains unknown.",
        ]
      : [],
  });
};

const compareRecords = (
  left: EvidenceBundle,
  right: EvidenceBundle,
  pairs: readonly BundleRecordPair[],
) => {
  const leftIds = new Set(left.records.map(({ evidence_id: id }) => id));
  const rightIds = new Set(right.records.map(({ evidence_id: id }) => id));
  const pairedLeft = new Set<string>();
  const pairedRight = new Set<string>();
  const changes: BundleChange[] = [];
  let changed = 0;
  for (const [index, pair] of pairs.entries()) {
    if (!leftIds.has(pair.left_evidence_id))
      throw recordPairFailure(
        index,
        "left_evidence_id",
        `Explicit pair references missing left evidence ${pair.left_evidence_id}`,
      );
    if (!rightIds.has(pair.right_evidence_id))
      throw recordPairFailure(
        index,
        "right_evidence_id",
        `Explicit pair references missing right evidence ${pair.right_evidence_id}`,
      );
    if (pairedLeft.has(pair.left_evidence_id))
      throw recordPairFailure(
        index,
        "left_evidence_id",
        "Explicit evidence pairs must be one-to-one",
      );
    if (pairedRight.has(pair.right_evidence_id))
      throw recordPairFailure(
        index,
        "right_evidence_id",
        "Explicit evidence pairs must be one-to-one",
      );
    pairedLeft.add(pair.left_evidence_id);
    pairedRight.add(pair.right_evidence_id);
    if (pair.left_evidence_id === pair.right_evidence_id) continue;
    changed += 1;
    changes.push({
      entity: "evidence",
      key: `pair:${pair.left_evidence_id}:${pair.right_evidence_id}`,
      classification: "changed",
      conclusion_kind: "observed_change",
      left_evidence_ids: [pair.left_evidence_id],
      right_evidence_ids: [pair.right_evidence_id],
      left_digest: pair.left_evidence_id.slice(3),
      right_digest: pair.right_evidence_id.slice(3),
      limitations: [],
    });
  }
  for (const id of pairedLeft) leftIds.delete(id);
  for (const id of pairedRight) rightIds.delete(id);
  const removed = [...leftIds].filter((id) => !rightIds.has(id));
  const added = [...rightIds].filter((id) => !leftIds.has(id));
  for (const [ids, side] of [
    [removed, "left"],
    [added, "right"],
  ] as const)
    for (const id of ids)
      changes.push({
        entity: "evidence",
        key: id,
        classification: "unknown",
        conclusion_kind: "unresolved_branch",
        left_evidence_ids: side === "left" ? [id] : [],
        right_evidence_ids: side === "right" ? [id] : [],
        left_digest: side === "left" ? id.slice(3) : null,
        right_digest: side === "right" ? id.slice(3) : null,
        limitations: [
          "EvidenceBundle has no inventory completeness marker; one-sided membership may reflect incomplete capture.",
        ],
      });
  return {
    changes,
    summary: {
      records_unchanged: leftIds.size - removed.length + pairs.length - changed,
      records_added: 0,
      records_removed: 0,
      records_changed: changed,
    },
  };
};

const recordPairFailure = (
  index: number,
  field: keyof BundleRecordPair,
  message: string,
): AnalysisInputError =>
  new AnalysisInputError("compare_bundles", { userMessage: message }, [
    { path: ["record_pairs", index, field], reason: "invalid_value", message },
  ]);

const compareUnknowns = (left: EvidenceBundle, right: EvidenceBundle) => {
  const leftHistories = groupUnknownHistories(left.unknowns);
  const rightHistories = groupUnknownHistories(right.unknowns);
  const ids = [...new Set([...leftHistories.keys(), ...rightHistories.keys()])];
  const changes: BundleChange[] = [];
  const summary = {
    unknowns_unchanged: 0,
    unknowns_added: 0,
    unknowns_removed: 0,
    unknowns_advanced: 0,
    unknowns_diverged: 0,
  };
  for (const id of ids) {
    const leftHistory = leftHistories.get(id);
    const rightHistory = rightHistories.get(id);
    if (leftHistory === undefined || rightHistory === undefined) {
      changes.push(unknownChange(id, "unknown", leftHistory, rightHistory));
      continue;
    }
    const sharedLength = Math.min(leftHistory.length, rightHistory.length);
    let matching = 0;
    while (
      matching < sharedLength &&
      leftHistory[matching]!.revision_digest ===
        rightHistory[matching]!.revision_digest
    )
      matching += 1;
    const advanced = matching === sharedLength;
    if (advanced && leftHistory.length === rightHistory.length) {
      summary.unknowns_unchanged += 1;
      continue;
    }
    summary[advanced ? "unknowns_advanced" : "unknowns_diverged"] += 1;
    const change = unknownChange(
      id,
      advanced ? "history_advanced" : "history_diverged",
      leftHistory,
      rightHistory,
    );
    if (advanced)
      change.extended_side =
        leftHistory.length > rightHistory.length ? "left" : "right";
    changes.push(change);
  }
  return { changes, summary };
};

const unknownChange = (
  id: string,
  classification: BundleChange["classification"],
  left: readonly ResidualUnknown[] | undefined,
  right: readonly ResidualUnknown[] | undefined,
): BundleChange => ({
  entity: "residual_unknown",
  key: id,
  classification,
  conclusion_kind:
    classification === "history_diverged"
      ? "contradiction"
      : classification === "history_advanced"
        ? "observed_change"
        : "unresolved_branch",
  left_evidence_ids: historyEvidenceIds(left ?? []),
  right_evidence_ids: historyEvidenceIds(right ?? []),
  left_digest: left?.at(-1)?.revision_digest ?? null,
  right_digest: right?.at(-1)?.revision_digest ?? null,
  limitations:
    left === undefined || right === undefined
      ? [
          "EvidenceBundle has no inventory completeness marker; one-sided history membership remains unknown.",
        ]
      : [],
});

const historyEvidenceIds = (history: readonly ResidualUnknown[]): string[] =>
  uniqueSorted(history.flatMap(referencedEvidenceIds));
