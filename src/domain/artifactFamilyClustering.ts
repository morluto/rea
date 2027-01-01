import { AnalysisError } from "./analysisErrorBase.js";
import { groupByNonNullKey } from "./appendToMapList.js";
import { z } from "zod";

import { uniqueSorted } from "./canonicalOrdering.js";
import { countValues } from "./valueCounts.js";
import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";
import type {
  ArtifactInventoryCoverage,
  ArtifactNode,
} from "./artifactGraph.js";
import { isImmutableEvidence, type Evidence } from "./evidence.js";
import {
  declaresCompleteInventory,
  parseArtifactInventoryEvidenceSteps,
  type InventorySet,
} from "./artifactInventoryEvidence.js";
import {
  buildMemberIndexSteps,
  memberIndexRowSchema,
} from "./artifactFamilyClusteringIndex.js";

import {
  selectedArtifactFamilyBudgets,
  createArtifactFamilyGraphAdmission,
  admitArtifactFamilyMembers,
  type ArtifactFamilyBudgets,
} from "./artifactFamilyClusteringLimits.js";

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
    members_outside_member_scope: z.number().int().nonnegative(),
    members_without_byte_root_digest: z.number().int().nonnegative(),
    nodes_examined: z.number().int().nonnegative(),
    nodes_without_byte_identity: z.number().int().nonnegative(),
    shared_member_minimum: z.number().int().positive(),
    member_scope: z.string().nullable(),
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
  readonly label: string;
  readonly evidenceId: string;
  readonly inventory: InventorySet;
  readonly reason: UnknownReason | null;
}

interface ComparableScope {
  readonly clustered: readonly MemberInventory[];
  readonly scopes: readonly ArtifactInventoryCoverage["scope"][];
  readonly majorityScope: ArtifactInventoryCoverage["scope"] | null;
}

const fixedLimitations = [
  "Content identity is measured; authorship, provenance and licensing are not.",
  "Identical content does not establish identical runtime behaviour or shared source.",
  "Members are comparable only through the inspection parameters each Evidence declares.",
  "A member absent from a family is described as unplaced with its reason, never as different.",
  "A re-packed container with identical members has no shared root digest, so it has no family; that relationship appears only in shared_members or partially_shared_members.",
  "A member whose root digest no other member shares has no family; it is counted in members_without_family and is not evidence of difference from any other member.",
] as const;

const placementBlocker = (input: {
  readonly inventory: InventorySet;
}): UnknownReason | null => {
  if (input.inventory.integrityContradictions.length > 0)
    return "contradictory-integrity";
  if (!declaresCompleteInventory(input.inventory))
    return "incomplete-inventory";
  return null;
};

const memberRow = (member: MemberInventory): MemberRow => ({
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

const hasByteRootDigest = (member: MemberInventory): boolean => {
  const root = rootNodeOf(member.inventory);
  return (
    root !== undefined &&
    root.format !== "directory" &&
    member.inventory.manifest.root_format !== "directory"
  );
};

function* parseMemberSteps(
  members: readonly { readonly label: string; readonly evidence: Evidence }[],
  budgets: ArtifactFamilyBudgets,
): Generator<
  void,
  {
    parsed: MemberInventory[];
    assemblyBytes: bigint;
  }
> {
  const admission = createArtifactFamilyGraphAdmission(members.length, budgets);
  const inventories = new WeakMap<
    Evidence,
    { readonly inventory: InventorySet; readonly evidenceId: string }
  >();
  const parsed: MemberInventory[] = [];
  for (const [index, member] of members.entries()) {
    try {
      let resolved = isImmutableEvidence(member.evidence)
        ? inventories.get(member.evidence)
        : undefined;
      if (resolved === undefined) {
        const source = yield* parseArtifactInventoryEvidenceSteps(
          member.evidence,
          {
            admitPhysicalInventory: (allocation) => admission.admit(allocation),
          },
        );
        resolved = {
          inventory: source.inventory,
          evidenceId: source.evidence[0]!.evidence_id,
        };
        if (isImmutableEvidence(member.evidence))
          inventories.set(member.evidence, resolved);
      }
      parsed.push({
        label: member.label,
        evidenceId: resolved.evidenceId,
        inventory: resolved.inventory,
        reason: placementBlocker({ inventory: resolved.inventory }),
      });
    } catch (cause) {
      if (cause instanceof AnalysisError)
        throw cause.retainDiagnostics({
          input_path: ["members", index, "evidence"],
        });
      throw cause;
    }
  }
  return { parsed, assemblyBytes: admission.bytes };
}

const comparableScope = (
  parsed: readonly MemberInventory[],
): ComparableScope => {
  const counts = countValues(
    parsed.map((entry) => entry.inventory.coverage.scope),
  );
  const scopes = [...counts.keys()].sort(compareUnicodeCodePoints);
  const majorityScope =
    scopes.find((scope) => (counts.get(scope) ?? 0) > parsed.length / 2) ??
    null;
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

const clusteringLimitations = (input: {
  readonly parsed: readonly MemberInventory[];
  readonly scopes: readonly ArtifactInventoryCoverage["scope"][];
  readonly majorityScope: ArtifactInventoryCoverage["scope"] | null;
  readonly memberCount: number;
  readonly sharedMemberMinimum: number;
  readonly withoutByteRootDigest: number;
  readonly nodesWithoutByteIdentity: number;
  readonly uniquenessComplete: boolean;
}): string[] =>
  uniqueSorted([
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

export function* clusterArtifactFamilySteps(
  members: readonly { readonly label: string; readonly evidence: Evidence }[],
  options: {
    readonly sharedMemberMinimum?: number;
    readonly budgets?: Partial<ArtifactFamilyBudgets>;
    readonly offset: number;
    readonly limit: number;
  },
): Generator<void, ArtifactFamilyClusteringResult> {
  const minimum = options.sharedMemberMinimum ?? members.length;
  const budgets = selectedArtifactFamilyBudgets(options.budgets);
  admitArtifactFamilyMembers(members.length, budgets);
  const { parsed, assemblyBytes } = yield* parseMemberSteps(members, budgets);
  const { clustered, scopes, majorityScope } = comparableScope(parsed);
  const complete = clustered.filter((entry) => entry.reason === null);
  const unplaced = clustered
    .filter(
      (entry): entry is MemberInventory & { readonly reason: UnknownReason } =>
        entry.reason !== null,
    )
    .map((entry) => ({ ...memberRow(entry), reason: entry.reason }))
    .sort(compareMemberRows);
  const familyEligible = complete.filter(hasByteRootDigest);
  let completeInventories = 0;
  let outsideMemberScope = 0;
  let withoutByteRootDigest = 0;
  for (const entry of parsed) {
    if (!declaresCompleteInventory(entry.inventory)) continue;
    completeInventories++;
    if (entry.inventory.coverage.scope !== majorityScope) outsideMemberScope++;
    if (!hasByteRootDigest(entry)) withoutByteRootDigest++;
  }

  const index = yield* buildMemberIndexSteps({
    observed: clustered.filter(
      (entry) =>
        entry.inventory.coverage.scope === majorityScope &&
        entry.reason !== "contradictory-integrity",
    ),
    uniquenessComplete: complete.length === members.length,
    counted: parsed,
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
  const page = families.slice(options.offset, options.offset + options.limit);
  return {
    status: statusFor({ compared: complete.length, examined: members.length }),
    summary: {
      members_examined: members.length,
      families: families.length,
      families_returned: page.length,
      shared_member_groups: index.shared.length,
      partially_shared_member_groups: index.partiallyShared.length,
      unique_members: index.uniquenessComplete ? index.unique.length : null,
      unresolved_member_groups: index.unresolved.length,
      members_without_family: complete.length - placedMembers,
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
}
