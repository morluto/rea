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

/**
 * One member's observation of an indexed graph member. A label is caller text
 * and repeated labels are permitted, so the member's own Evidence id travels
 * with every observation: it keeps the count per member and keeps source
 * identity available in a result that no longer carries family rows.
 */
export const memberObservationSchema = z.strictObject({
  label: z.string(),
  evidence_id: z.string(),
});

export const memberIndexRowSchema = z.strictObject({
  artifact_id: z.string(),
  sha256: z.string(),
  /** Distinct producer formats the members reported for one artifact id. */
  formats: z.array(z.string()),
  observations: z.array(memberObservationSchema),
  member_count: z.number().int().positive(),
});

export type MemberObservation = z.infer<typeof memberObservationSchema>;
export type MemberIndexRow = z.infer<typeof memberIndexRowSchema>;

/** The member facts the index reads: one inventory, labelled by its caller. */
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

/**
 * Whether one node's identity commits to its own bytes. A directory node has
 * no content of its own, and a manifest-declared directory root is
 * graph-derived even when its node reports a byte format, so neither can
 * support a shared-content claim.
 */
const supportsByteIdentity = (
  node: ArtifactNode,
  inventory: InventorySet,
): boolean =>
  node.format !== "directory" &&
  (node.artifact_id !== inventory.manifest.root_artifact_id ||
    inventory.manifest.root_format !== "directory");

/**
 * Index observed content sharing. A singleton is unique only when every
 * selected inventory can establish absence; otherwise its status is unresolved.
 */
export const buildMemberIndex = (input: {
  /** Trustworthy observations inside the settled scope, including incomplete inventories. */
  readonly observed: readonly MemberIndexMember[];
  /** Absence is established only when every selected inventory is complete and comparable. */
  readonly uniquenessComplete: boolean;
  /**
   * Every parsed member whose observed nodes must be counted, including
   * incomplete inventories and members outside the settled scope.
   */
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
      readonly formats: Set<string>;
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
        // A directory node's identity covers member names and child identities
        // rather than bytes, and unread entries are not committed, so it cannot
        // support a content-sharing claim. It is counted above instead of here
        // so the omission stays visible even when this loop never runs.
        if (!supportsByteIdentity(node, entry.inventory)) continue;
        const observation = {
          label: entry.label,
          evidence_id: entry.evidenceId,
        };
        const existing = index.get(node.artifact_id);
        if (existing === undefined)
          index.set(node.artifact_id, {
            node,
            formats: new Set([node.format]),
            observations: [observation],
          });
        else {
          // Identity commits only to the digest, so two members can classify one
          // artifact id differently; keep every reported format instead of
          // letting the first member's classification stand.
          existing.formats.add(node.format);
          existing.observations.push(observation);
        }
      }
  const rows: MemberIndexRow[] = [];
  for (const entry of index.values()) {
    const row: MemberIndexRow = {
      artifact_id: entry.node.artifact_id,
      sha256: entry.node.sha256,
      formats: [...entry.formats].sort(compareUnicodeCodePoints),
      // One observation per member, so repeated labels keep distinct members.
      observations: [...entry.observations].sort(
        (left, right) =>
          compareUnicodeCodePoints(left.label, right.label) ||
          compareUnicodeCodePoints(left.evidence_id, right.evidence_id),
      ),
      member_count: entry.observations.length,
    };
    rows.push(row);
  }
  rows.sort(
    (left, right) =>
      right.member_count - left.member_count ||
      compareUnicodeCodePoints(left.artifact_id, right.artifact_id),
  );
  return {
    nodesExamined,
    nodesWithoutByteIdentity,
    shared: rows.filter(
      (row) => row.member_count > 1 && row.member_count >= input.minimum,
    ),
    partiallyShared: rows.filter(
      (row) => row.member_count > 1 && row.member_count < input.minimum,
    ),
    unique: !input.uniquenessComplete
      ? []
      : rows.filter((row) => row.member_count === 1),
    unresolved: input.uniquenessComplete
      ? []
      : rows.filter((row) => row.member_count === 1),
    uniquenessComplete: input.uniquenessComplete,
  };
};
