import { groupByNonNullKey } from "../appendToMapList.js";
import type { ManagedComparisonScope } from "./managedMemberComparisonCoverage.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import {
  managedMemberInspectionSchema,
  type ManagedMemberInspection,
} from "./managedArtifact.js";
import { readManagedInspectionEvidence } from "./managedInspectionEvidence.js";
import type {
  ManagedMemberComparisonResult,
  ManagedMemberComparisonSide,
} from "./managedMemberComparison.js";
import { signatureIdentity } from "./managedMemberSignatureIdentity.js";
type Method = ManagedMemberInspection["methods"][number];
type Field = ManagedMemberInspection["fields"][number];

type MatchBasis =
  ManagedMemberComparisonResult["methods"][number]["match"]["basis"];
type ConcreteMatchBasis = Exclude<MatchBasis, "none">;

interface Keyed<Item> {
  readonly item: Item;
  readonly identity: string;
  readonly identityUnavailable: boolean;
  readonly exactKey: string | null;
  readonly signatureKey: string | null;
  readonly signatureId: string;
  readonly structuralKey: string | null;
}

interface MatchedPair<Item> {
  readonly left: Keyed<Item>;
  readonly right: Keyed<Item>;
  readonly basis: ConcreteMatchBasis;
  readonly confidence: "exact" | "high";
}

interface Ambiguous<Item> {
  readonly left: readonly Keyed<Item>[];
  readonly right: readonly Keyed<Item>[];
  readonly basis: ConcreteMatchBasis;
}

type DeclaredName = readonly ["nominal-name-sha256", string] | null;
const keyIdentity = (
  item: Method | Field,
  declaringType: DeclaredName,
  kind: "method" | "field",
) => {
  const signatureId = signatureIdentity(item.signature);
  return {
    identity: digestCanonicalValue(
      [declaringType, item.name],
      "Managed comparison",
    ),
    identityUnavailable: declaringType === null,
    signatureId,
    signatureKey:
      declaringType === null
        ? null
        : digestCanonicalValue(
            [`${kind}-signature`, declaringType, item.name, signatureId],
            "Managed comparison",
          ),
  };
};

const keyMethod = (item: Method, declared: DeclaredName): Keyed<Method> => ({
  item,
  ...keyIdentity(item, declared, "method"),
  exactKey:
    item.body.status === "present" &&
    item.body.il_sha256 !== null &&
    item.body.normalized_il_sha256 !== null
      ? digestCanonicalValue(
          [
            "method-exact",
            signatureIdentity(item.signature),
            item.body.il_sha256,
            item.body.normalized_il_sha256,
          ],
          "Managed comparison",
        )
      : null,
  structuralKey:
    item.signature.parse_status === "decoded" && item.body.status === "present"
      ? digestCanonicalValue(
          [
            "method-structural",
            signatureIdentity(item.signature),
            item.body.status,
            item.body.header_format,
            item.body.il_size,
            item.body.max_stack,
            item.body.init_locals,
            item.body.opcode_counts,
            item.body.anchors.map(({ opcode, operand_kind, operand }) => [
              opcode,
              operand_kind,
              operand_kind === "constant" ? operand : null,
            ]),
            item.body.exception_regions.map((region) => [
              region.flags,
              region.try_length,
              region.handler_length,
              region.class_token === null ? null : "type-token",
              region.filter_offset === null ? null : "filter",
            ]),
          ],
          "Managed comparison",
        )
      : null,
});

const keyField = (item: Field, declared: DeclaredName): Keyed<Field> => ({
  item,
  ...keyIdentity(item, declared, "field"),
  exactKey:
    item.signature.parse_status === "decoded"
      ? digestCanonicalValue(
          ["field-exact", signatureIdentity(item.signature)],
          "Managed comparison",
        )
      : null,
  structuralKey: null,
});

const matchMembers = <Item extends Declared>(
  left: readonly Keyed<Item>[],
  right: readonly Keyed<Item>[],
  exactBasis: "exact-il-signature" | "field-signature",
  allowRemap: boolean,
) => {
  const structuralKey = ({ structuralKey }: Keyed<Item>) => structuralKey;
  const structural = exactBasis === "exact-il-signature";
  const rounds: MatchRound<Item>[] = [
    { basis: exactBasis, key: declaredAs(({ exactKey }) => exactKey) },
    {
      basis: "exact-signature",
      key: ({ signatureKey }) => signatureKey,
      competitionKey: ({ signatureId }) => signatureId,
    },
  ];
  if (structural)
    rounds.push({
      basis: "structural-method-shape",
      key: declaredAs(structuralKey),
      competitionKey: structuralKey,
    });
  rounds.push({
    basis: exactBasis,
    key: ({ exactKey }) => (allowRemap ? exactKey : null),
    remap: true,
  });
  if (structural)
    rounds.push({
      basis: "structural-method-shape",
      key: allowRemap ? structuralKey : () => null,
      competitionKey: structuralKey,
      remap: true,
    });
  return matchByKeys<Item>({ left, right, rounds });
};

export type ManagedMethodMatches = ReturnType<typeof matchMembers<Method>>;
export type ManagedFieldMatches = ReturnType<typeof matchMembers<Field>>;

interface MatchRound<Item> {
  readonly basis: ConcreteMatchBasis;
  readonly key: (item: Keyed<Item>) => string | null;
  readonly competitionKey?: (item: Keyed<Item>) => string | null;
  readonly remap?: true;
}

interface MatchByKeysInput<Item> {
  readonly left: readonly Keyed<Item>[];
  readonly right: readonly Keyed<Item>[];
  readonly rounds: readonly MatchRound<Item>[];
}

const declaredAs =
  <Item>(key: (item: Keyed<Item>) => string | null) =>
  (item: Keyed<Item>): string | null => {
    const value = key(item);
    return value === null || item.identityUnavailable
      ? null
      : digestCanonicalValue([item.identity, value], "Managed comparison");
  };

const matchByKeys = <Item extends Declared>({
  left,
  right,
  rounds,
}: MatchByKeysInput<Item>): {
  readonly pairs: readonly MatchedPair<Item>[];
  readonly ambiguous: readonly Ambiguous<Item>[];
  readonly leftOnly: readonly Keyed<Item>[];
  readonly rightOnly: readonly Keyed<Item>[];
} => {
  const usedLeft = new Set<Keyed<Item>>();
  const usedRight = new Set<Keyed<Item>>();
  const pairedLeft = new Set<Keyed<Item>>();
  const pairedRight = new Set<Keyed<Item>>();
  const pairs: MatchedPair<Item>[] = [];
  const ambiguous: Ambiguous<Item>[] = [];
  for (const round of rounds) {
    const competitionKey = round.competitionKey ?? ((item) => item.exactKey);
    const unpairedLeft = unpairedOf(left, pairedLeft);
    const unpairedRight = unpairedOf(right, pairedRight);
    const declarable = declaredCandidates(
      unpairedLeft,
      unpairedRight,
      competitionKey,
    );
    const openLeft = left.filter((item) => !usedLeft.has(item));
    const openRight = right.filter((item) => !usedRight.has(item));
    const remapContested =
      round.remap === true
        ? ownerlessContested([openLeft, openRight], competitionKey)
        : new Set<string>();
    const leftGroups = groupByNonNullKey(
      round.remap === true
        ? remappable(openLeft, unpairedRight, competitionKey, remapContested)
        : openLeft.filter(declarable),
      round.key,
    );
    const rightGroups = groupByNonNullKey(
      round.remap === true
        ? remappable(openRight, unpairedLeft, competitionKey, remapContested)
        : openRight.filter(declarable),
      round.key,
    );
    for (const [key, leftItems] of leftGroups) {
      const rightItems = rightGroups.get(key);
      if (rightItems === undefined) continue;
      const refused =
        round.remap === true &&
        [...leftItems, ...rightItems].some(
          ({ identityUnavailable }) => identityUnavailable,
        );
      if (!refused && leftItems.length === 1 && rightItems.length === 1) {
        const [leftItem] = leftItems;
        const [rightItem] = rightItems;
        if (leftItem === undefined || rightItem === undefined) continue;
        usedLeft.add(leftItem);
        usedRight.add(rightItem);
        pairedLeft.add(leftItem);
        pairedRight.add(rightItem);
        pairs.push({
          left: leftItem,
          right: rightItem,
          basis: round.basis,
          confidence:
            round.basis === "exact-il-signature" ||
            round.basis === "exact-signature" ||
            round.basis === "field-signature"
              ? "exact"
              : "high",
        });
      } else {
        for (const item of leftItems) usedLeft.add(item);
        for (const item of rightItems) usedRight.add(item);
        ambiguous.push({
          left: leftItems,
          right: rightItems,
          basis: round.basis,
        });
      }
    }
  }
  for (const group of unresolvedSignatureAmbiguities(
    left.filter((item) => !usedLeft.has(item)),
    right.filter((item) => !usedRight.has(item)),
    ownerlessContested(
      [unpairedOf(left, pairedLeft), unpairedOf(right, pairedRight)],
      (member) => member.signatureId,
    ),
  )) {
    for (const item of group.left) usedLeft.add(item);
    for (const item of group.right) usedRight.add(item);
    ambiguous.push(group);
  }
  return {
    pairs,
    ambiguous,
    leftOnly: left.filter((item) => !usedLeft.has(item)),
    rightOnly: right.filter((item) => !usedRight.has(item)),
  };
};

const unresolvedSignatureAmbiguities = <Item extends Declared>(
  left: readonly Keyed<Item>[],
  right: readonly Keyed<Item>[],
  contested: ReadonlySet<string>,
): Ambiguous<Item>[] => {
  const key = (member: Keyed<Item>): string =>
    competitionIdentityKey(member, member.signatureId) ?? "";
  const leftGroups = groupByNonNullKey(left, key);
  const rightGroups = groupByNonNullKey(right, key);
  const groups: Ambiguous<Item>[] = [];
  for (const [signature, leftItems] of leftGroups) {
    const rightItems = rightGroups.get(signature);
    if (!contested.has(signature) || rightItems === undefined) continue;
    groups.push({
      left: leftItems,
      right: rightItems,
      basis: "exact-signature",
    });
  }
  return groups;
};

interface Declared {
  readonly declaring_type: string | null;
  readonly name: string;
}

const unpairedOf = <Item>(
  items: readonly Keyed<Item>[],
  paired: ReadonlySet<Keyed<Item>>,
): Keyed<Item>[] => items.filter((item) => !paired.has(item));

const competitionIdentityKey = <Item extends Declared>(
  member: Keyed<Item>,
  evidenceKey: string | null,
): string | null =>
  evidenceKey === null ? null : JSON.stringify([member.item.name, evidenceKey]);

const ownerlessContested = <Item extends Declared>(
  sides: readonly (readonly Keyed<Item>[])[],
  keyOf: (item: Keyed<Item>) => string | null,
): ReadonlySet<string> => {
  const contested = new Set<string>();
  for (const side of sides) {
    const seen = new Map<string, number>();
    const ownerless = new Set<string>();
    for (const member of side) {
      const key = competitionIdentityKey(member, keyOf(member));
      if (key === null) continue;
      seen.set(key, (seen.get(key) ?? 0) + 1);
      if (member.identityUnavailable) ownerless.add(key);
    }
    for (const key of ownerless)
      if ((seen.get(key) ?? 0) > 1) contested.add(key);
  }
  return contested;
};

const remappable = <Item extends Declared>(
  items: readonly Keyed<Item>[],
  others: readonly Keyed<Item>[],
  keyOf: (item: Keyed<Item>) => string | null,
  contested: ReadonlySet<string>,
): Keyed<Item>[] => {
  const kept = new Set(others.map(({ identity }) => identity));
  return items.filter((member) => {
    const key = keyOf(member);
    return (
      (key !== null &&
        contested.has(competitionIdentityKey(member, key) ?? "")) ||
      member.identityUnavailable ||
      !kept.has(member.identity)
    );
  });
};

const declaredCandidates = <Item extends Declared>(
  left: readonly Keyed<Item>[],
  right: readonly Keyed<Item>[],
  keyOf: (item: Keyed<Item>) => string | null,
): ((member: Keyed<Item>) => boolean) => {
  const contested = ownerlessContested([left, right], keyOf);
  return (member) => {
    if (member.identityUnavailable) return false;
    const key = competitionIdentityKey(member, keyOf(member));
    return key === null || !contested.has(key);
  };
};

const matchObserved = <Item extends Declared>(
  left: readonly Item[],
  right: readonly Item[],
  sides: {
    readonly inLeft: (item: Item) => boolean;
    readonly inRight: (item: Item) => boolean;
  },
  match: (
    left: readonly Keyed<Item>[],
    right: readonly Keyed<Item>[],
  ) => ReturnType<typeof matchByKeys<Item>>,
  keyLeft: (item: Item) => Keyed<Item>,
  keyRight: (item: Item) => Keyed<Item>,
): ReturnType<typeof matchByKeys<Item>> => {
  const matched = match(
    left.filter(sides.inRight).map(keyLeft),
    right.filter(sides.inLeft).map(keyRight),
  );
  return {
    ...matched,
    leftOnly: [
      ...matched.leftOnly,
      ...left.filter((item) => !sides.inRight(item)).map(keyLeft),
    ],
    rightOnly: [
      ...matched.rightOnly,
      ...right.filter((item) => !sides.inLeft(item)).map(keyRight),
    ],
  };
};

export const keyMembers = (
  left: ManagedMemberComparisonSide,
  right: ManagedMemberComparisonSide,
  scope: ManagedComparisonScope,
): {
  readonly methodMatches: ManagedMethodMatches;
  readonly fieldMatches: ManagedFieldMatches;
} => {
  const declared = (
    inspection: ManagedMemberInspection,
    side: ManagedComparisonScope["left"],
  ): ((item: Method | Field) => DeclaredName) => {
    return (item) => {
      if (!inspection.nesting_read || side.emptyMemberNames.has(item))
        return null;
      const digest = side.names.get(item.declaring_type_token ?? "");
      return digest == null ? null : ["nominal-name-sha256", digest];
    };
  };
  const declaredLeft = declared(left.result, scope.left);
  const declaredRight = declared(right.result, scope.right);
  const matchable = {
    inLeft: (item: Method | Field) =>
      !scope.right.emptyMemberNames.has(item) && scope.inLeft(item),
    inRight: (item: Method | Field) =>
      !scope.left.emptyMemberNames.has(item) && scope.inRight(item),
  };
  return {
    methodMatches: matchObserved(
      left.result.methods,
      right.result.methods,
      matchable,
      (a, b) =>
        matchMembers(
          a,
          b,
          "exact-il-signature",
          scope.left.inventoryComplete.method &&
            scope.right.inventoryComplete.method,
        ),
      (item) => keyMethod(item, declaredLeft(item)),
      (item) => keyMethod(item, declaredRight(item)),
    ),
    fieldMatches: matchObserved(
      left.result.fields,
      right.result.fields,
      matchable,
      (a, b) =>
        matchMembers(
          a,
          b,
          "field-signature",
          scope.left.inventoryComplete.field &&
            scope.right.inventoryComplete.field,
        ),
      (item) => keyField(item, declaredLeft(item)),
      (item) => keyField(item, declaredRight(item)),
    ),
  };
};

export const readManagedMemberEvidence = (
  evidence: unknown,
  path: "left" | "right",
) =>
  readManagedInspectionEvidence(
    evidence,
    "inspect_managed_members",
    managedMemberInspectionSchema,
    { operation: "compare_managed_members", path: [path] },
  );
