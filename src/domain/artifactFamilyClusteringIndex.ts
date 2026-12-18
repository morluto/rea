import { z } from "zod";

import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";
import type {
  ArtifactInventoryCoverage,
  ArtifactNode,
} from "./artifactGraph.js";
import type { InventorySet } from "./artifactInventoryEvidence.js";

import {
  admitArtifactFamilyIndex,
  type ArtifactFamilyBudgets,
} from "./artifactFamilyClusteringLimits.js";

export const memberObservationSchema = z.strictObject({
  label: z.string(),
  evidence_id: z.string(),
});

export const memberIndexRowSchema = z.strictObject({
  artifact_id: z.string(),
  sha256: z.string(),
  formats: z.array(z.string()),
  observations: z.array(memberObservationSchema),
  member_count: z.number().int().positive(),
});

export type MemberObservation = z.infer<typeof memberObservationSchema>;
export type MemberIndexRow = z.infer<typeof memberIndexRowSchema>;

export interface MemberIndexMember {
  readonly label: string;
  readonly evidenceId: string;
  readonly inventory: InventorySet;
}

export interface MemberIndex {
  readonly shared: MemberIndexRow[];
  readonly partiallyShared: MemberIndexRow[];
  readonly unique: MemberIndexRow[];
  readonly unresolved: MemberIndexRow[];
  readonly nodesExamined: number;
  readonly nodesWithoutByteIdentity: number;
  readonly uniquenessComplete: boolean;
}

const supportsByteIdentity = (
  node: ArtifactNode,
  inventory: InventorySet,
): boolean =>
  node.format !== "directory" &&
  (node.artifact_id !== inventory.manifest.root_artifact_id ||
    inventory.manifest.root_format !== "directory");

export const buildMemberIndex = (input: {
  readonly observed: readonly MemberIndexMember[];
  readonly uniquenessComplete: boolean;
  readonly counted: readonly MemberIndexMember[];
  readonly minimum: number;
  readonly scope: ArtifactInventoryCoverage["scope"] | null;
  readonly budgets: ArtifactFamilyBudgets;
  readonly assemblyBytes?: bigint;
}): MemberIndex => {
  const nodesExamined = admitArtifactFamilyIndex(
    input.counted,
    input.budgets,
    input.assemblyBytes,
  );
  const index = new Map<
    string,
    {
      readonly node: ArtifactNode;
      formats?: Set<string>;
      readonly observations: MemberObservation[];
    }
  >();
  // Omissions are counted whether or not the index is built: an unmeasured
  // count must never publish as an exact zero when the node cap fires or no
  // scope is settled.
  let nodesWithoutByteIdentity = 0;
  for (const entry of input.counted)
    for (const node of entry.inventory.nodes)
      if (!supportsByteIdentity(node, entry.inventory))
        nodesWithoutByteIdentity += 1;
  if (input.scope !== null)
    for (const entry of input.observed)
      for (const node of entry.inventory.nodes) {
        if (!supportsByteIdentity(node, entry.inventory)) continue;
        const observation = {
          label: entry.label,
          evidence_id: entry.evidenceId,
        };
        const existing = index.get(node.artifact_id);
        if (existing === undefined)
          index.set(node.artifact_id, {
            node,
            observations: [observation],
          });
        else {
          if (node.format !== existing.node.format)
            (existing.formats ??= new Set([existing.node.format])).add(
              node.format,
            );
          existing.observations.push(observation);
        }
      }
  const shared: MemberIndexRow[] = [];
  const partiallyShared: MemberIndexRow[] = [];
  const singletons: MemberIndexRow[] = [];
  for (const entry of index.values()) {
    const row: MemberIndexRow = {
      artifact_id: entry.node.artifact_id,
      sha256: entry.node.sha256,
      formats:
        entry.formats === undefined
          ? [entry.node.format]
          : [...entry.formats].sort(compareUnicodeCodePoints),
      observations: entry.observations.sort(
        (left, right) =>
          compareUnicodeCodePoints(left.label, right.label) ||
          compareUnicodeCodePoints(left.evidence_id, right.evidence_id),
      ),
      member_count: entry.observations.length,
    };
    if (row.member_count === 1) singletons.push(row);
    else if (row.member_count >= input.minimum) shared.push(row);
    else partiallyShared.push(row);
  }
  for (const rows of [shared, partiallyShared, singletons])
    rows.sort(
      (left, right) =>
        right.member_count - left.member_count ||
        compareUnicodeCodePoints(left.artifact_id, right.artifact_id),
    );
  return {
    nodesExamined,
    nodesWithoutByteIdentity,
    shared,
    partiallyShared,
    unique: input.uniquenessComplete ? singletons : [],
    unresolved: input.uniquenessComplete ? [] : singletons,
    uniquenessComplete: input.uniquenessComplete,
  };
};
