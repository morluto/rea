import { AnalysisError } from "./analysisErrorBase.js";
import { groupByNonNullKey } from "./appendToMapList.js";
import { z } from "zod";

import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";
import type {
  ArtifactInventoryCoverage,
  ArtifactNode,
} from "./artifactGraph.js";
import { isImmutableEvidence, type Evidence } from "./evidence.js";
import {
  declaresCompleteInventory,
  parseArtifactInventoryEvidence,
  type InventorySet,
} from "./artifactInventoryEvidence.js";
import {
  buildMemberIndex,
  memberIndexRowSchema,
} from "./artifactFamilyClusteringIndex.js";

import {
  selectedArtifactFamilyBudgets,
  createArtifactFamilyGraphAdmission,
  admitArtifactFamilyMembers,
  type ArtifactFamilyBudgets,
} from "./artifactFamilyClusteringLimits.js";

/**
 * The only family tier that can exist: the inventory graph digest commits to
 * the root node's own content digest, so an identical graph implies identical
 * root bytes. A re-packed container with identical members therefore has no
 * family; its relationship is reported through the shared member index.
 */
const familyTierSchema = z.literal("root-sha256");
const clusterStatusSchema = z.enum(["partitioned", "partial", "unknown"]);
const unknownReasonSchema = z.enum([
  "incomplete-inventory",
  "incomparable-coverage-scope",
  "contradictory-integrity",
]);

const memberRowSchema = z.strictObject({
  label: z.string(),
  evidence_id: z.string(),
  root_sha256: z.string().nullable(),
  manifest_id: z.string().nullable(),
  coverage_status: z.string(),
  coverage_scope: z.string(),
});

const unknownMemberRowSchema = memberRowSchema.extend({
  reason: unknownReasonSchema,
});

const familySchema = z.strictObject({
  family_id: z.string(),
  tier: familyTierSchema,
  basis: z.string(),
  members: z.array(memberRowSchema),
});

/** Deterministic Evidence-backed partition of two or more artifact inventories. */
export const artifactFamilyClusteringResultSchema = z.strictObject({
  status: clusterStatusSchema,
  summary: z.strictObject({
    members_examined: z.number().int().positive(),
    families: z.number().int().nonnegative(),
    families_returned: z.number().int().nonnegative(),
    shared_member_groups: z.number().int().nonnegative(),
    partially_shared_member_groups: z.number().int().nonnegative(),
    unique_members: z.number().int().nonnegative().nullable(),
    unresolved_member_groups: z.number().int().nonnegative(),
    members_without_family: z.number().int().nonnegative(),
    members_with_complete_inventory: z.number().int().nonnegative(),
    members_with_unknown_inventory: z.number().int().nonnegative(),
    members_outside_member_scope: z.number().int().nonnegative(),
    members_without_byte_root_digest: z.number().int().nonnegative(),
  }),
  families: z.array(familySchema),
  unplaced_members: z.array(unknownMemberRowSchema),
  shared_members: z.array(memberIndexRowSchema),
  partially_shared_members: z.array(memberIndexRowSchema),
  unique_members: z.array(memberIndexRowSchema),
  unresolved_members: z.array(memberIndexRowSchema),
  coverage: z.strictObject({
    members_examined: z.number().int().positive(),
    members_with_complete_inventory: z.number().int().nonnegative(),
    members_with_unknown_inventory: z.number().int().nonnegative(),
    /**
     * Members with complete inventories whose declared coverage scope is not the
     * clustered scope; with no strict majority no scope is settled, so every
     * complete member counts. Incomplete members are counted by
     * `members_with_unknown_inventory` and keep their own scope in their row.
     */
    members_outside_member_scope: z.number().int().nonnegative(),
    /**
     * Complete members whose root digest is derived from their graph, not root
     * bytes. Counted over every complete inventory the call read, whether or
     * not a scope settled, so an unmeasured count never publishes as zero.
     */
    members_without_byte_root_digest: z.number().int().nonnegative(),
    /** Graph nodes in every parsed inventory, including incomplete or out-of-scope members. */
    nodes_examined: z.number().int().nonnegative(),
    /** Directory nodes, whose identity is graph-derived, left out of the index. */
    nodes_without_byte_identity: z.number().int().nonnegative(),
    shared_member_minimum: z.number().int().positive(),
    member_scope: z.string().nullable(),
    /** First family row of the returned page; the member index is never paged. */
    families_offset: z.number().int().nonnegative(),
    families_limit: z.number().int().positive(),
  }),
  limitations: z.array(z.string()),
});

export type ArtifactFamilyClusteringResult = z.infer<
  typeof artifactFamilyClusteringResultSchema
>;

type UnknownReason = z.infer<typeof unknownReasonSchema>;
type MemberRow = z.infer<typeof memberRowSchema>;
interface MemberInventory {
  /** Position in the caller's array: repeated labels still count as members. */
  readonly index: number;
  readonly label: string;
  readonly evidenceId: string;
  readonly inventory: InventorySet;
}

interface ComparableScope {
  readonly clustered: readonly (MemberInventory & {
    readonly reason: UnknownReason | null;
  })[];
  readonly scopes: readonly ArtifactInventoryCoverage["scope"][];
  readonly majorityScope: ArtifactInventoryCoverage["scope"] | null;
}

const orderedUnique = (values: readonly string[]): string[] =>
  [...new Set(values)].sort(compareUnicodeCodePoints);

const fixedLimitations = [
  "Content identity is measured; authorship, provenance and licensing are not.",
  "Identical content does not establish identical runtime behaviour or shared source.",
  "Members are comparable only through the inspection parameters each Evidence declares.",
  "A member absent from a family is described as unplaced with its reason, never as different.",
  "A re-packed container with identical members has no shared root digest, so it has no family; that relationship appears only in shared_members or partially_shared_members.",
  "A member whose root digest no other member shares has no family; it is counted in members_without_family and is not evidence of difference from any other member.",
] as const;

/**
 * The first declaration that prevents a comparable placement, if any. Both a
 * missing graph member and a producer that declares incomplete child coverage
 * leave the inventory incomparable, so both are reported the same way rather
 * than leaving the member out of every row.
 */
const placementBlocker = (input: {
  readonly inventory: InventorySet;
}): UnknownReason | null => {
  if (input.inventory.integrityContradictions.length > 0)
    return "contradictory-integrity";
  if (!declaresCompleteInventory(input.inventory))
    return "incomplete-inventory";
  return null;
};

const memberRow = (
  member: MemberInventory & { readonly reason?: UnknownReason },
): MemberRow => ({
  label: member.label,
  evidence_id: member.evidenceId,
  root_sha256: member.inventory.manifest.root_sha256,
  manifest_id: member.inventory.manifest.manifest_id,
  coverage_status: member.inventory.coverage.status,
  coverage_scope: member.inventory.coverage.scope,
});

const rootNodeOf = (inventory: InventorySet): ArtifactNode | undefined =>
  inventory.nodes.find(
    (node) => node.artifact_id === inventory.manifest.root_artifact_id,
  );

/**
 * Whether the producer digest commits to the root's own bytes. A directory root
 * has no content of its own, so its digest is derived from member names and
 * child identities instead; entries whose content was not read, such as symlink
 * targets, are not committed, so such a digest cannot support a byte-identity
 * claim even between identically named trees. Both producer facts are checked:
 * the manifest's declared root format and the root node's own format, so a
 * disagreement between them stays unresolved rather than aligned.
 */
const hasByteRootDigest = (member: MemberInventory): boolean => {
  const root = rootNodeOf(member.inventory);
  return (
    root !== undefined &&
    root.format !== "directory" &&
    member.inventory.manifest.root_format !== "directory"
  );
};

/** Count repeated values, retaining only the values that repeat. */
const repeatedValues = (
  values: readonly string[],
): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
};

/** Reuse authenticated records within one call; the format owner admits every new graph first. */
const parseMembers = (
  members: readonly { readonly label: string; readonly evidence: Evidence }[],
  budgets: ArtifactFamilyBudgets,
) => {
  const admission = createArtifactFamilyGraphAdmission(members.length, budgets);
  const inventories = new WeakMap<
    Evidence,
    { readonly inventory: InventorySet; readonly evidenceId: string }
  >();
  const parsed = members.map((member, index) => {
    try {
      let resolved = isImmutableEvidence(member.evidence)
        ? inventories.get(member.evidence)
        : undefined;
      if (resolved === undefined) {
        const parsed = parseArtifactInventoryEvidence(member.evidence, {
          admitPhysicalInventory: (allocation) => admission.admit(allocation),
        });
        resolved = {
          inventory: parsed.inventory,
          evidenceId: parsed.evidence[0]!.evidence_id,
        };
        if (isImmutableEvidence(member.evidence))
          inventories.set(member.evidence, resolved);
      }
      return {
        index,
        label: member.label,
        evidenceId: resolved.evidenceId,
        inventory: resolved.inventory,
        reason: placementBlocker({ inventory: resolved.inventory }),
      };
    } catch (cause) {
      if (cause instanceof AnalysisError)
        throw cause.retainDiagnostics({
          input_path: ["members", index, "evidence"],
        });
      throw cause;
    }
  });
  return { parsed, assemblyBytes: admission.bytes };
};

/**
 * Settle the one inventory scope a call may cluster over. Only a strict
 * majority defines it: a tie would otherwise let code-point order decide which
 * member is the outlier.
 */
const comparableScope = (
  parsed: readonly (MemberInventory & {
    readonly reason: UnknownReason | null;
  })[],
): ComparableScope => {
  const scopes: readonly ArtifactInventoryCoverage["scope"][] = [
    ...new Set(parsed.map((entry) => entry.inventory.coverage.scope)),
  ].sort(compareUnicodeCodePoints);
  const counts = repeatedValues(
    parsed.map((entry) => entry.inventory.coverage.scope),
  );
  const ranked = [...scopes].sort(
    (left, right) =>
      (counts.get(right) ?? 0) - (counts.get(left) ?? 0) ||
      compareUnicodeCodePoints(left, right),
  );
  const majorityScope =
    scopes.length <= 1
      ? (scopes[0] ?? null)
      : (counts.get(ranked[0]!) ?? 0) > parsed.length / 2
        ? ranked[0]!
        : null;
  return {
    scopes,
    majorityScope,
    clustered: parsed.map((entry) =>
      majorityScope !== null && entry.inventory.coverage.scope === majorityScope
        ? entry
        : {
            ...entry,
            reason: entry.reason ?? ("incomparable-coverage-scope" as const),
          },
    ),
  };
};

const compareMemberRows = (left: MemberRow, right: MemberRow): number =>
  compareUnicodeCodePoints(left.label, right.label) ||
  compareUnicodeCodePoints(left.evidence_id, right.evidence_id);

/** Build only byte-identity families; unplaced observations are not families. */
const buildFamilies = (
  complete: readonly MemberInventory[],
): ArtifactFamilyClusteringResult["families"] => {
  return [
    ...groupByNonNullKey(
      complete,
      (entry) => entry.inventory.manifest.root_sha256,
    ),
  ]
    .filter(([, members]) => members.length > 1)
    .sort(([left], [right]) => compareUnicodeCodePoints(left, right))
    .map(([digest, members]) => ({
      family_id: `root-${digest}`,
      tier: "root-sha256" as const,
      basis:
        "Identical root content digest; these members are byte-identical at the inspected root.",
      members: members.map(memberRow).sort(compareMemberRows),
    }));
};

const statusFor = (input: {
  readonly compared: number;
  readonly examined: number;
}): z.infer<typeof clusterStatusSchema> =>
  input.compared === 0
    ? "unknown"
    : input.compared === input.examined
      ? "partitioned"
      : "partial";

/** Every limitation this result must state: fixed rules plus this call's facts. */
const clusteringLimitations = (input: {
  readonly parsed: readonly (MemberInventory & {
    readonly reason: UnknownReason | null;
  })[];
  readonly scopes: readonly ArtifactInventoryCoverage["scope"][];
  readonly majorityScope: ArtifactInventoryCoverage["scope"] | null;
  readonly memberCount: number;
  readonly sharedMemberMinimum: number;
  readonly withoutByteRootDigest: number;
  readonly nodesWithoutByteIdentity: number;
  readonly uniquenessComplete: boolean;
}): string[] =>
  orderedUnique([
    ...fixedLimitations,
    ...(input.uniquenessComplete
      ? []
      : [
          "Unique members cannot be established while any selected inventory is incomplete, contradictory, or outside the comparable scope; observed shared content remains reported.",
        ]),
    ...input.parsed.flatMap((entry) =>
      entry.inventory.limitations.map((item) => `${entry.label}: ${item}`),
    ),
    ...(input.scopes.length > 1
      ? [
          input.majorityScope === null
            ? `Members declare different inventory coverage scopes (${input.scopes.join(", ")}) with no strict majority; nothing was clustered and no member is described as different.`
            : `Members declare different inventory coverage scopes (${input.scopes.join(", ")}); only ${input.majorityScope} members were clustered.`,
        ]
      : []),
    ...(input.withoutByteRootDigest === 0
      ? []
      : [
          `${input.withoutByteRootDigest} of ${input.memberCount} members have a root digest derived from their inventory graph rather than the root's own bytes; that digest cannot support a byte-identity claim, so none of them is ever placed in a root-sha256 family.`,
        ]),
    ...(input.nodesWithoutByteIdentity === 0
      ? []
      : [
          `${input.nodesWithoutByteIdentity} directory nodes are excluded from the member index: their identity covers member names and child identities, not bytes, so it cannot support a shared or unique content claim.`,
        ]),
    ...(input.sharedMemberMinimum > input.memberCount
      ? []
      : [
          `A member counts as shared only when it appears in at least ${input.sharedMemberMinimum} of ${input.memberCount} members; members below that threshold are reported separately as partially shared, never dropped.`,
        ]),
    "Exhausting the returned page is not complete capture; every family remains addressable by paging.",
  ]);

/** Partition authenticated inventories into families and a shared/unique member index. */
export const clusterArtifactFamilies = (
  members: readonly { readonly label: string; readonly evidence: Evidence }[],
  options: {
    readonly sharedMemberMinimum?: number;
    readonly budgets?: Partial<ArtifactFamilyBudgets>;
    readonly offset: number;
    readonly limit: number;
  },
): ArtifactFamilyClusteringResult => {
  const minimum = options.sharedMemberMinimum ?? members.length;
  const budgets = selectedArtifactFamilyBudgets(options.budgets);
  admitArtifactFamilyMembers(members.length, budgets);
  const { parsed, assemblyBytes } = parseMembers(members, budgets);
  const { clustered, scopes, majorityScope } = comparableScope(parsed);
  const placed = clustered.filter((entry) => entry.reason === null);
  // Only complete comparable inventories can establish family placement.
  const complete = placed;
  // Node visits and byte-identity facts describe observations, including partial
  // inventories; completeness instead controls whether absence can be established.
  const counted = parsed;
  const unplaced = clustered
    .filter(
      (entry): entry is MemberInventory & { readonly reason: UnknownReason } =>
        entry.reason !== null,
    )
    .map((entry) => ({ ...memberRow(entry), reason: entry.reason }))
    .sort(compareMemberRows);
  // Only a producer digest of the root's own bytes can support a byte-identity
  // claim; the rest stay indexed and counted instead of being called identical.
  const familyEligible = complete.filter(hasByteRootDigest);
  const withoutByteRootDigest = parsed.filter(
    (entry) =>
      declaresCompleteInventory(entry.inventory) && !hasByteRootDigest(entry),
  ).length;

  const index = buildMemberIndex({
    observed: clustered.filter(
      (entry) =>
        entry.inventory.coverage.scope === majorityScope &&
        entry.reason !== "contradictory-integrity",
    ),
    uniquenessComplete: complete.length === members.length,
    counted,
    minimum,
    scope: majorityScope,
    budgets,
    assemblyBytes,
  });
  const families = buildFamilies(familyEligible);
  const limitations = clusteringLimitations({
    parsed,
    scopes,
    majorityScope,
    memberCount: members.length,
    sharedMemberMinimum: minimum,
    withoutByteRootDigest,
    nodesWithoutByteIdentity: index.nodesWithoutByteIdentity,
    uniquenessComplete: complete.length === members.length,
  });

  const placedMembers = families.reduce(
    (total, family) => total + family.members.length,
    0,
  );
  const compared = clustered.filter((entry) => entry.reason === null).length;
  const page = families.slice(options.offset, options.offset + options.limit);
  // Completeness and scope are separate facts: a member can declare a complete
  // inventory and still sit outside the scope a call could cluster over.
  const completeInventories = parsed.filter((entry) =>
    declaresCompleteInventory(entry.inventory),
  ).length;
  // Counted on the scope axis only, and only for members whose own inventory is
  // complete: an incomplete member is already explained by the unknown-inventory
  // count, and its declared scope stays visible in its own row. With no strict
  // majority no scope is settled, so every complete member is outside it.
  const outsideMemberScope = parsed.filter(
    (entry) =>
      declaresCompleteInventory(entry.inventory) &&
      entry.inventory.coverage.scope !== majorityScope,
  ).length;
  return {
    status: statusFor({ compared, examined: members.length }),
    summary: {
      members_examined: members.length,
      families: families.length,
      families_returned: page.length,
      shared_member_groups: index.shared.length,
      partially_shared_member_groups: index.partiallyShared.length,
      unique_members: index.uniquenessComplete ? index.unique.length : null,
      unresolved_member_groups: index.unresolved.length,
      members_without_family: compared - placedMembers,
      members_with_complete_inventory: completeInventories,
      members_with_unknown_inventory: members.length - completeInventories,
      members_outside_member_scope: outsideMemberScope,
      members_without_byte_root_digest: withoutByteRootDigest,
    },
    families: page,
    unplaced_members: unplaced,
    shared_members: index.shared,
    partially_shared_members: index.partiallyShared,
    unique_members: index.unique,
    unresolved_members: index.unresolved,
    coverage: {
      members_examined: members.length,
      members_with_complete_inventory: completeInventories,
      members_with_unknown_inventory: members.length - completeInventories,
      members_outside_member_scope: outsideMemberScope,
      members_without_byte_root_digest: withoutByteRootDigest,
      nodes_examined: index.nodesExamined,
      nodes_without_byte_identity: index.nodesWithoutByteIdentity,
      shared_member_minimum: minimum,
      member_scope: majorityScope,
      families_offset: options.offset,
      families_limit: options.limit,
    },
    limitations,
  };
};
