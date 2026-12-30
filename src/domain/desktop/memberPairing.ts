import { unescapeJsonPointerToken } from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import { isTimestamp } from "./appTask.js";
import {
  isGeneratedId,
  isGuid,
  isIdentifyingAttribute,
  isPlaceholder,
  isSaveNumberedId,
  rankAttributes,
} from "./attributeRank.js";
import {
  isPositionalKey,
  memberPositionKeys,
  numberedInOrder,
} from "./positionalKeys.js";
import {
  attributesOf,
  childCandidates,
  condition,
  countUnspelledPairs,
  holdingCondition,
  MAX_PAIRED,
  pairSuffix,
  type Attribute,
  type Candidates,
} from "./selectorCandidates.js";
import { pairRecordsById } from "./jsonRecordPairing.js";
import { resolvePointer } from "./viewPointer.js";
import { selectorOf } from "./viewSelector.js";
import { isRecord, ownField as own } from "../../kernel/isRecord.js";

const selectable = (value: string) =>
  !value.includes("][") && !isTimestamp(value) && !isPlaceholder(value);

const attributeName = (key: string) => key !== "" && !/[=[\]]/u.test(key);

const pairsOf = (paired: readonly (Attribute & { tier: number })[]) =>
  paired
    .flatMap((first, index) =>
      paired.slice(index + 1).map((second) => ({
        tier: first.tier + second.tier,
        suffix: pairSuffix(first, second),
      })),
    )
    .toSorted((left, right) => left.tier - right.tier)
    .map(({ suffix }) => suffix);

const candidatesOf = (
  member: JsonValue,
  names: Map<string, number>,
  positional: ReadonlySet<string>,
  saved: ReadonlySet<string>,
  json = false,
): Candidates | undefined => {
  if (!isRecord(member)) return undefined;
  const name = own(member, "name");
  if (typeof name !== "string" || !selectable(name)) return undefined;
  const attributes = json ? [] : Object.entries(attributesOf(member));
  const usable = attributes.flatMap(([key, value]) =>
    typeof value === "string" &&
    attributeName(key) &&
    selectable(value) &&
    !isPositionalKey(positional, name, key)
      ? [{ key, value }]
      : [],
  );
  const children = json ? [] : childCandidates(member);
  const placed =
    children.length === 0
      ? []
      : usable.filter(
          ({ key }) =>
            isIdentifyingAttribute(key) && isPositionalKey(saved, name, key),
        );
  const numbered = usable.filter(({ key, value }) =>
    isSaveNumberedId(key, value),
  );
  const reserved = new Set([...placed, ...numbered]);
  const generated = usable.filter(
    (field) =>
      !reserved.has(field) &&
      ((isIdentifyingAttribute(field.key) && isGeneratedId(field.value)) ||
        isGuid(field.value)),
  );
  const generatedFields = new Set(generated);
  const identities = usable.filter(
    (field) =>
      isIdentifyingAttribute(field.key) &&
      !generatedFields.has(field) &&
      !reserved.has(field),
  );
  const named = (key: string) => key.toLowerCase() === "name";
  const ranked = [
    ...rankAttributes(
      usable.filter(
        (field) =>
          !isIdentifyingAttribute(field.key) && !generatedFields.has(field),
      ),
    ),
    ...numbered.map((field) => ({ ...field, tier: 3 as const })),
  ];
  const pairable = ranked.filter(({ tier }) => tier < 3);
  const suffixes = [
    "",
    ...[
      ...identities.filter(({ key }) => named(key)),
      ...identities.filter(({ key }) => !named(key)),
      ...pairable,
    ].map(condition),
    // generation-cap: member pairs offered as selector conditions
    ...pairsOf(pairable.slice(0, MAX_PAIRED)),
    ...ranked.filter(({ tier }) => tier === 3).map(condition),
  ];
  suffixes.push(
    ...children,
    ...placed.map(condition),
    ...generated.map(condition),
  );
  const number = names.get(name) ?? names.size;
  names.set(name, number);
  const ids = suffixes.map((suffix) => `${String(number)}${suffix}`);
  const choosable =
    identities.length > 0 ? identities.length + 1 : suffixes.length;
  return {
    name,
    number,
    ids,
    choosable,
    byChild:
      suffixes.length - children.length - placed.length - generated.length,
    identified: identities.length + 1,
    generated: generated.length,
    pairable: pairable.map(({ key }) => key),
  };
};

const pairingOrder = ({
  ids,
  choosable,
  identified,
  generated,
}: Candidates): number[] => {
  const last = ids.length - generated;
  const ranks = Array.from({ length: ids.length }, (_, at) => at);
  return [
    ...ranks.slice(0, Math.min(identified, choosable)),
    ...ranks.slice(last),
    ...ranks.slice(Math.min(identified, choosable), Math.min(choosable, last)),
  ];
};

const selectorAt = ({ name, number, ids }: Candidates, index: number) =>
  `[name=${name}]${(ids[index] ?? "").slice(String(number).length)}`;

const countIds = (members: readonly (Candidates | undefined)[]) => {
  const counts = new Map<string, number>();
  for (const candidates of members)
    for (const id of candidates?.ids ?? [])
      counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
};

const placesOf = (members: readonly JsonValue[]) => {
  const seen = new Map<string, number>();
  return members.map((member) => {
    const name = isRecord(member) ? own(member, "name") : undefined;
    if (typeof name !== "string") return undefined;
    const before = seen.get(name) ?? 0;
    seen.set(name, before + 1);
    return `${String(before)}^@${name}`;
  });
};

const renamedAttribute = (newer: JsonValue, older: JsonValue) => {
  if (!isRecord(newer) || !isRecord(older)) return undefined;
  const [after, before] = [own(newer, "attributes"), own(older, "attributes")];
  if (
    own(newer, "name") !== own(older, "name") ||
    !isRecord(after) ||
    !isRecord(before)
  )
    return undefined;
  const keys = Object.keys(after);
  const changed = keys.filter((key) => own(before, key) !== after[key]);
  const [key] = changed;
  return keys.length === Object.keys(before).length &&
    changed.length === 1 &&
    key !== undefined &&
    Object.hasOwn(before, key) &&
    isIdentifyingAttribute(key) &&
    JSON.stringify(own(newer, "children")) ===
      JSON.stringify(own(older, "children"))
    ? { key, before: before[key], after: after[key] }
    : undefined;
};

interface Pairing {
  readonly members: readonly JsonValue[];
  readonly candidates: readonly (Candidates | undefined)[];
  readonly counts: ReadonlyMap<string, number>;
  readonly keys: (string | undefined)[];
  readonly partners: (number | undefined)[];
}

const renameKeys = (
  sides: {
    readonly newer: Pairing;
    readonly older: Pairing;
    readonly numberedOnBothSides: (tag: string, key: string) => boolean;
  },
  candidates: Candidates,
  id: string,
  { key, after, before }: NonNullable<ReturnType<typeof renamedAttribute>>,
) => {
  const { newer, older } = sides;
  const paired = selectorOf(id.slice(String(candidates.number).length))?.[0]
    ?.key;
  if (
    paired === undefined ||
    !sides.numberedOnBothSides(candidates.name, paired)
  )
    return undefined;
  const spelled = (side: Pairing, value: JsonValue | undefined) => {
    const suffix = typeof value === "string" ? condition({ key, value }) : "";
    return suffix !== "" &&
      side.counts.get(`${String(candidates.number)}${suffix}`) === 1
      ? `[name=${candidates.name}]${suffix}`
      : undefined;
  };
  const [mine, theirs] = [spelled(newer, after), spelled(older, before)];
  return mine === undefined || theirs === undefined
    ? undefined
    : { newer: mine, older: theirs };
};

const pairRenamed = (newer: Pairing, older: Pairing) => {
  let orderByTag: Map<string, Map<string, boolean>> | undefined;
  const sides = {
    newer,
    older,
    numberedOnBothSides: (tag: string, key: string): boolean => {
      orderByTag ??= new Map();
      let byKey = orderByTag.get(tag);
      if (byKey === undefined) {
        byKey = new Map();
        orderByTag.set(tag, byKey);
      }
      let ordered = byKey.get(key);
      if (ordered === undefined) {
        ordered =
          numberedInOrder(newer.members, tag, key) &&
          numberedInOrder(older.members, tag, key);
        byKey.set(key, ordered);
      }
      return ordered;
    },
  };
  const unpaired = new Map<string, number>();
  placesOf(older.members).forEach((place, index) => {
    if (place !== undefined && older.partners[index] === undefined)
      unpaired.set(place, index);
  });
  placesOf(newer.members).forEach((place, index) => {
    const match = place === undefined ? undefined : unpaired.get(place);
    const candidates = newer.candidates[index];
    const theirs = match === undefined ? undefined : older.candidates[match];
    if (
      match === undefined ||
      candidates === undefined ||
      theirs === undefined ||
      newer.partners[index] !== undefined
    )
      return;
    const attribute = renamedAttribute(
      newer.members[index] ?? null,
      older.members[match] ?? null,
    );
    if (attribute === undefined) return;
    const shared = new Set(theirs.ids);
    const at = candidates.ids.findIndex(
      (id, position) =>
        position >= candidates.choosable &&
        newer.counts.get(id) === 1 &&
        older.counts.get(id) === 1 &&
        shared.has(id),
    );
    if (at < 0) return;
    const keys = renameKeys(
      sides,
      candidates,
      candidates.ids[at] ?? "",
      attribute,
    );
    newer.keys[index] = keys?.newer ?? selectorAt(candidates, at);
    older.keys[match] = keys?.older ?? selectorAt(candidates, at);
    newer.partners[index] = match;
    older.partners[match] = index;
  });
};

export interface ListPlace {
  readonly root: boolean;
  readonly owner?: string;
}

export const holdsTagOnly = (list: string): ListPlace => {
  const owner = selectorOf(
    unescapeJsonPointerToken(list.split("/").at(-2) ?? ""),
  )?.find(({ prefix, key }) => prefix === "" && key === "name")?.value;
  return {
    root: /(?:^|\/)root\/children$/u.test(list),
    ...(owner === undefined ? {} : { owner }),
  };
};

const pluralOf = (owner: string | undefined, tag: string) => {
  const [list, one] = [owner?.toLowerCase() ?? "", tag.toLowerCase()];
  return (
    list === `${one}s` ||
    list === `${one}es` ||
    (one.endsWith("y") && list === `${one.slice(0, -1)}ies`)
  );
};

const holdTagOnly = (newer: Pairing, older: Pairing, place: ListPlace) => {
  newer.partners.forEach((match, index) => {
    const candidates = newer.candidates[index];
    const deep =
      candidates !== undefined && pluralOf(place.owner, candidates.name);
    if (
      match === undefined ||
      candidates === undefined ||
      newer.keys[index] !== `[name=${candidates.name}]` ||
      (!place.root && !deep)
    )
      return;
    const held = holdingCondition(
      newer.members[index] ?? null,
      older.members[match] ?? null,
      !place.root,
    );
    if (held !== undefined)
      newer.keys[index] = older.keys[match] =
        `[name=${candidates.name}]${held}`;
  });
};

interface PairedSide {
  readonly keys: readonly string[];
  readonly partners: readonly (number | undefined)[];
}

const pairElements = (
  newer: readonly JsonValue[],
  older: readonly JsonValue[],
  place?: ListPlace,
  json = false,
): { readonly newer: PairedSide; readonly older: PairedSide } => {
  const names = new Map<string, number>();
  const { positional, saved } = memberPositionKeys(newer, older);
  const prepare = (members: readonly JsonValue[]) => {
    const candidates = members.map((member) =>
      candidatesOf(member, names, positional, saved, json),
    );
    return {
      members,
      candidates,
      counts: countIds(candidates),
      keys: members.map<string | undefined>(() => undefined),
      partners: members.map<number | undefined>(() => undefined),
    } satisfies Pairing;
  };
  const current = prepare(newer);
  const prior = prepare(older);
  countUnspelledPairs([current, prior]);
  const oldById = new Map<string, number>();
  prior.candidates.forEach((candidates, index) => {
    for (const at of candidates === undefined ? [] : pairingOrder(candidates)) {
      const id = candidates?.ids[at] ?? "";
      if (prior.counts.get(id) === 1) oldById.set(id, index);
    }
  });
  current.candidates.forEach((candidates, index) => {
    if (candidates === undefined) return;
    for (const at of pairingOrder(candidates)) {
      const id: string = candidates.ids[at] ?? "";
      const match = current.counts.get(id) === 1 ? oldById.get(id) : undefined;
      if (match === undefined || prior.partners[match] !== undefined) continue;
      current.keys[index] = prior.keys[match] = selectorAt(candidates, at);
      current.partners[index] = match;
      prior.partners[match] = index;
      return;
    }
  });
  pairRenamed(current, prior);
  if (place !== undefined) holdTagOnly(current, prior, place);
  const unmatched = (
    candidates: Candidates | undefined,
    here: ReadonlyMap<string, number>,
    there: ReadonlyMap<string, number>,
  ) => {
    if (candidates === undefined) return undefined;
    const last =
      newer.length === older.length ? candidates.byChild : candidates.choosable;
    const at = candidates.ids
      .slice(0, Math.min(candidates.choosable, last))
      .findIndex((id) => here.get(id) === 1 && !there.has(id));
    return at < 0 ? undefined : selectorAt(candidates, at);
  };
  for (const [here, there] of [
    [current, prior],
    [prior, current],
  ] as const)
    here.candidates.forEach((candidates, index) => {
      here.keys[index] ??= unmatched(candidates, here.counts, there.counts);
    });
  for (let index = 0; index < Math.min(newer.length, older.length); index += 1)
    if (current.keys[index] === undefined && prior.keys[index] === undefined) {
      current.partners[index] = index;
      prior.partners[index] = index;
    }
  const side = ({ keys, partners }: Pairing): PairedSide => ({
    keys: keys.map((key, index) => key ?? String(index)),
    partners,
  });
  return {
    newer: side(current),
    older: side(prior),
  };
};

type PairedPair = {
  readonly newer: PairedSide;
  readonly older: PairedSide;
  readonly generatedIds?: NonNullable<
    ReturnType<typeof pairRecordsById>
  >["generatedIds"];
};
type PairingMemo = WeakMap<object, WeakMap<object, Map<string, PairedPair>>>;

let activePairings: PairingMemo | undefined;

export const withPairingCache = <T>(callback: () => T): T => {
  const previous = activePairings;
  activePairings = new WeakMap();
  try {
    return callback();
  } finally {
    activePairings = previous;
  }
};

const placeKey = (place: ListPlace | undefined): string =>
  place === undefined ? "" : JSON.stringify([place.root, place.owner ?? null]);

export const pairMembers = (
  newer: readonly JsonValue[],
  older: readonly JsonValue[],
  place: ListPlace | undefined,
  format: string | null | undefined,
): PairedPair => {
  const cache = activePairings;
  if (cache === undefined)
    return (
      (format === "xml" ? undefined : pairRecordsById(newer, older)) ??
      pairElements(newer, older, place, format !== "xml")
    );
  let byOlder = cache.get(newer);
  if (byOlder === undefined) {
    byOlder = new WeakMap();
    cache.set(newer, byOlder);
  }
  let byKey = byOlder.get(older);
  if (byKey === undefined) {
    byKey = new Map();
    byOlder.set(older, byKey);
  }
  const key = `${String(format)}\u0000${placeKey(place)}`;
  let paired = byKey.get(key);
  if (paired === undefined) {
    paired =
      (format === "xml" ? undefined : pairRecordsById(newer, older)) ??
      pairElements(newer, older, place, format !== "xml");
    byKey.set(key, paired);
  }
  return paired;
};

type SeedPartners = readonly (number | undefined)[];
type SeedPairings = WeakMap<object, WeakMap<object, Map<string, SeedPartners>>>;

let activeSeedPairings: SeedPairings | undefined;

export const withSeedPairingCache = <T>(callback: () => T): T => {
  if (activeSeedPairings !== undefined) return callback();
  const cache: SeedPairings = new WeakMap();
  activeSeedPairings = cache;
  try {
    return callback();
  } finally {
    activeSeedPairings = undefined;
  }
};

const seedPartners = (
  ends: {
    readonly baseline: JsonValue & object;
    readonly final: JsonValue & object;
  },
  list: string,
  newer: readonly JsonValue[],
  older: readonly JsonValue[],
): SeedPartners => {
  const cache = activeSeedPairings;
  if (cache === undefined)
    return pairMembers(newer, older, holdsTagOnly(list), "xml").newer.partners;
  let byBaseline = cache.get(ends.final);
  if (byBaseline === undefined) {
    byBaseline = new WeakMap();
    cache.set(ends.final, byBaseline);
  }
  let byList = byBaseline.get(ends.baseline);
  if (byList === undefined) {
    byList = new Map();
    byBaseline.set(ends.baseline, byList);
  }
  let partners = byList.get(list);
  if (partners === undefined) {
    partners = pairMembers(newer, older, holdsTagOnly(list), "xml").newer
      .partners;
    byList.set(list, partners);
  }
  return partners;
};

export const pairedAtSeed = (
  ends: {
    readonly baseline: JsonValue | null;
    readonly final: JsonValue | null;
  },
  member: string,
): JsonValue | undefined => {
  const list = /^(?<list>.*\/children)\/[^/]+$/u.exec(member)?.groups?.list;
  const newer =
    list === undefined ? undefined : resolvePointer(ends.final, list, "xml");
  const older =
    list === undefined ? undefined : resolvePointer(ends.baseline, list, "xml");
  const element = resolvePointer(ends.final, member, "xml");
  if (
    list === undefined ||
    !Array.isArray(newer) ||
    !Array.isArray(older) ||
    ends.final === null ||
    typeof ends.final !== "object" ||
    ends.baseline === null ||
    typeof ends.baseline !== "object"
  )
    return undefined;
  const index = newer.indexOf(element ?? null);
  if (index < 0) return undefined;
  const partner = seedPartners(
    { baseline: ends.baseline, final: ends.final },
    list,
    newer,
    older,
  )[index];
  return partner === undefined ? undefined : older[partner];
};
