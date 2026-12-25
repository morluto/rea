import { appendToMapList } from "../appendToMapList.js";
import { heldAmpersandSpellings } from "./environmentStateWriteCreateCalls.js";
import type { JsonValue } from "../jsonValue.js";
import { compareUnicodeCodePoints as compare } from "../unicodeCodePointOrder.js";
import {
  ownMember,
  isObject,
  locateItems,
  pointerTo,
  same,
  scalarText,
  type JsonObject,
  type StateEntity,
} from "./environmentStateRules.js";
import {
  emptySpellings,
  isBlankValue,
  siblingTrimmedClocks,
  type FieldRule,
  type InsertRule,
  type WriteBody,
  type WriteCall,
  type WriteResponse,
} from "./environmentStateWriteRules.js";
import {
  containsDelimited,
  containsNumber,
  generatedIntegerDigits,
  integerOf,
  isUuid,
  readClock,
  sequenceNumber,
  slugSpellings,
  sortedStrings,
  type ClockFormat,
  type ClockReading,
} from "../environment/environmentStateWriteValues.js";
import {
  composedValue,
  createdComposer,
} from "./environmentStateWriteComposed.js";
import { referenceRule } from "./environmentStateWriteReferences.js";
import {
  fittedClockFormat,
  showsFixedWidth,
} from "../environment/environmentStateWriteClockFormats.js";
import {
  COPY_MIN_LENGTH,
  instantMembers,
  referencedMembers,
  storedMembers,
  strandedCopies,
  templateRule,
} from "./environmentStateWriteCopies.js";
import {
  unexplainedRenewals,
  GENERATED,
} from "./environmentStateWriteGenerated.js";
import {
  createdMadeObject,
  createdNestedClock,
  createdToken,
  isClockNear,
  pairedStamps,
  pinnedEchoes,
  staleActorFields,
} from "./environmentStateWriteStamps.js";
import {
  changeRule,
  heldClock,
  sameSecondClocks,
  sentRule,
  slugRule,
  type SlugIndex,
  type SlugSource,
  type UpdateEvidence,
} from "./environmentStateWriteChanges.js";

export interface CreateEvidence {
  readonly entity: JsonObject;
  readonly call: WriteCall & { readonly body: JsonObject };
  readonly idField: string;
  readonly startMs: number | undefined;
  readonly collection: readonly JsonObject[];
  readonly type: readonly JsonObject[];
  readonly named?: (id: string) => readonly StateEntity[];
  readonly hints?: readonly FieldRule[];
}

const slugIndex = (): SlugIndex => ({
  unique: new Map(),
  ambiguous: new Map(),
});

interface BodyIndex {
  readonly copies: ReadonlyMap<string, string>;
  readonly slugs: SlugIndex;
}

const addSlugs = (
  slugs: SlugIndex,
  member: string,
  sent: string,
  own = false,
): void => {
  for (const { slug, ampersand } of slugSpellings(sent)) {
    if (!own && slug === sent) continue;
    const candidates = slugs.ambiguous.get(slug);
    if (candidates !== undefined) {
      candidates.add(member);
      continue;
    }
    const previous = slugs.unique.get(slug);
    if (previous === undefined)
      slugs.unique.set(slug, {
        from: member,
        ...(ampersand === undefined ? {} : { ampersand }),
      });
    else if (previous.from !== member) {
      slugs.unique.delete(slug);
      slugs.ambiguous.set(slug, new Set([previous.from, member]));
    }
  }
};

const indexBody = (body: JsonObject): BodyIndex => {
  const copies = new Map<string, string>();
  const pending: { readonly value: JsonValue; readonly pointer: string }[] = [
    { value: body, pointer: "" },
  ];
  for (let at = 0; at < pending.length; at += 1) {
    const next = pending[at]!;
    if (typeof next.value === "string") {
      if (next.value.length >= COPY_MIN_LENGTH && !copies.has(next.value))
        copies.set(next.value, next.pointer);
      continue;
    }
    const children: [string, JsonValue][] = Array.isArray(next.value)
      ? next.value.map((item, index) => [String(index), item])
      : isObject(next.value)
        ? Object.entries(next.value)
        : [];
    for (const [key, item] of children)
      pending.push({
        value: item,
        pointer: `${next.pointer}${pointerTo(key)}`,
      });
  }
  const slugs = slugIndex();
  for (const [member, sent] of Object.entries(body))
    if (typeof sent === "string") addSlugs(slugs, member, sent);
  return { copies, slugs };
};

export const nextInteger = (
  members: readonly JsonObject[],
  field: string,
  exemplar?: JsonValue,
): number | undefined => {
  let largest: number | undefined;
  for (const member of members) {
    const value = sequenceNumber(ownMember(member, field), exemplar);
    if (value !== undefined && (largest === undefined || value > largest))
      largest = value;
  }
  return largest === undefined ? undefined : largest + 1;
};

const identityRule = (field: string, value: JsonValue): FieldRule => ({
  field,
  rule: "identity",
  generator:
    integerOf(value) !== undefined
      ? "sequence"
      : isUuid(value)
        ? "uuid"
        : "token",
});

const requestRule = (
  evidence: CreateEvidence,
  index: BodyIndex,
  field: string,
  value: JsonValue,
): FieldRule | "ambiguous-path" | Set<string> | undefined => {
  const { body, pathValues } = evidence.call;
  if (Object.hasOwn(body, field) && same(body[field], value))
    return { field, rule: "echo" };
  if (Object.hasOwn(body, field) && same(sortedStrings(body[field]), value))
    return { field, rule: "echo", sorted: true };
  if (typeof value === "string" && value.length >= COPY_MIN_LENGTH) {
    const from = index.copies.get(value);
    if (from !== undefined) return { field, rule: "copy", from };
  }
  const text = scalarText(value);
  const paths = [...pathValues].filter(
    ([, value]) => text !== undefined && text === value,
  );
  if (paths.length > 1) return "ambiguous-path";
  if (paths.length === 1) return { field, rule: "path", from: paths[0]![0] };
  if (typeof value !== "string" || value.length < 3) return undefined;
  const source = index.slugs.unique.get(value);
  return source === undefined
    ? index.slugs.ambiguous.get(value)
    : slugRule(field, source);
};

const learnedClockFormat = (
  format: ClockFormat,
  field: string,
  value: JsonValue,
  type: readonly JsonObject[],
): ClockFormat => {
  let learned = format;
  for (const member of type) {
    const fitted = fittedClockFormat(learned, ownMember(member, field), value);
    if (fitted?.kind === "iso" && fitted.trimmed === true) learned = fitted;
  }
  return type.some((member) =>
    showsFixedWidth(format, ownMember(member, field)),
  )
    ? format
    : learned;
};

export const createdInteger = (
  field: string,
  entity: JsonObject,
  type: readonly JsonObject[],
): "independent" | "linked" | undefined => {
  const value = ownMember(entity, field);
  const digits = generatedIntegerDigits(value);
  if (
    digits === undefined ||
    readClock(value) !== undefined ||
    type.length === 0
  )
    return undefined;
  const held = new Set([digits]);
  const distinct = type.every((member) => {
    const other = generatedIntegerDigits(ownMember(member, field));
    if (
      other === undefined ||
      typeof ownMember(member, field) !== typeof value ||
      other.length !== digits.length ||
      held.has(other)
    )
      return false;
    held.add(other);
    return true;
  });
  if (!distinct) return undefined;
  return Object.entries(entity).some(
    ([other, kept]) =>
      other !== field &&
      (kept === value ||
        containsNumber(kept, digits) ||
        (typeof kept === "object" &&
          kept !== null &&
          containsDelimited(kept, digits))),
  )
    ? "linked"
    : "independent";
};

const generatedRule = (
  evidence: CreateEvidence,
  field: string,
  value: JsonValue,
): FieldRule | undefined => {
  if (field === evidence.idField) return identityRule(field, value);
  const clock = readClock(value);
  if (clock !== undefined && isClockNear(value, evidence.startMs))
    return {
      field,
      rule: "clock",
      format: learnedClockFormat(clock.format, field, value, evidence.type),
    };
  const integer = sequenceNumber(value);
  if (integer !== undefined) {
    if (nextInteger(evidence.collection, field, value) === integer)
      return { field, rule: "sequence", scope: "collection" };
    if (nextInteger(evidence.type, field, value) === integer)
      return { field, rule: "sequence", scope: "type" };
  }
  if (
    (isUuid(value) &&
      evidence.type.length > 0 &&
      evidence.type.every((member) => ownMember(member, field) !== value)) ||
    createdInteger(field, evidence.entity, evidence.type) === "independent"
  )
    return { field, rule: "unique" };
  if (createdToken(field, evidence.entity, evidence.type) === "independent")
    return { field, rule: "unique" };
  return (
    createdNestedClock(field, value, evidence) ??
    createdMadeObject(field, value, evidence)
  );
};

const unreferenced = (
  rules: readonly FieldRule[],
  pinned: Set<string>,
): Set<string> => {
  for (const rule of rules)
    if (rule.rule === "reference") pinned.delete(rule.member);
  return pinned;
};

const bodyOf = (
  body: JsonObject,
  echoed: ReadonlySet<string>,
  required: readonly string[],
): WriteBody => ({
  accepted: Object.keys(body).filter((member) => echoed.has(member)),
  fixed: Object.entries(body)
    .filter(([member]) => !echoed.has(member))
    .map(([member, sent]) => ({ member, sent })),
  required: [...required],
  identity: null,
  kinds: [],
});

const heldSlugRule = (
  rule: FieldRule | undefined,
  sent: JsonObject,
  held: readonly JsonObject[],
): FieldRule | undefined => {
  if (rule?.rule !== "slug") return rule;
  const shown = heldAmpersandSpellings(rule, held);
  const source = ownMember(sent, rule.from);
  if (typeof source === "string" && source.includes("&"))
    return shown.has("unknown") ||
      shown.has(rule.ampersand === "and" ? "dropped" : "and")
      ? undefined
      : rule;
  if (shown.has("and") && shown.has("dropped")) return undefined;
  return shown.has("and") && !shown.has("unknown")
    ? { ...rule, ampersand: "and" }
    : rule;
};

const spellsMore = (composed: FieldRule, template: FieldRule): boolean =>
  composed.rule === "composed" &&
  template.rule === "template" &&
  composed.parts.some((part) => "from" in part && part.from !== template.from);

export const explainCreate = (
  evidence: CreateEvidence,
): {
  readonly rules: FieldRule[];
  readonly body: WriteBody;
  readonly tied: boolean;
} => {
  const ruled: FieldRule[] = [];
  const unexplained: string[] = [];
  const index = indexBody(evidence.call.body);
  const refusedSlugs = new Map<string, string>();
  const constants: string[] = [];
  const ambiguousSources = new Set<Set<string>>();
  let ambiguousPath = false;
  for (const [field, value] of Object.entries(evidence.entity)) {
    const requested = requestRule(evidence, index, field, value);
    if (requested === "ambiguous-path") {
      ambiguousPath = true;
      unexplained.push(field);
      continue;
    }
    if (requested instanceof Set) {
      ambiguousSources.add(requested);
      constants.push(field);
      continue;
    }
    const held = heldSlugRule(requested, evidence.call.body, evidence.type);
    if (requested?.rule === "slug" && held === undefined)
      refusedSlugs.set(field, requested.from);
    const rule =
      held ??
      generatedRule(evidence, field, value) ??
      (evidence.named === undefined
        ? undefined
        : referenceRule(field, value, evidence.call.body, evidence.named));
    if (rule === undefined) unexplained.push(field);
    else ruled.push(rule);
  }
  const rules = siblingTrimmedClocks(ruled, evidence.entity, ...evidence.type);
  const echoed = new Set(
    rules.flatMap((rule) =>
      rule.rule === "echo"
        ? [scalarText(ownMember(evidence.entity, rule.field))]
        : [],
    ),
  );
  const sources = [
    ...rules.filter((rule) => GENERATED.has(rule.rule)),
    ...rules.filter(
      (rule) =>
        rule.rule === "copy" &&
        !echoed.has(scalarText(ownMember(evidence.entity, rule.field))),
    ),
  ];
  const composed = createdComposer(evidence.entity, rules, evidence.type);
  const hints = new Map<string, Extract<FieldRule, { rule: "composed" }>[]>();
  const indexHints = unexplained.length > 1;
  if (indexHints)
    for (const rule of evidence.hints ?? [])
      if (rule.rule === "composed") appendToMapList(hints, rule.field, rule);
  for (const field of unexplained) {
    const candidates = indexHints ? hints.get(field) : evidence.hints;
    const hinted = candidates?.find(
      (rule) =>
        rule.rule === "composed" &&
        rule.field === field &&
        composedValue(rule.parts, evidence.entity) ===
          ownMember(evidence.entity, field),
    );
    if (hinted !== undefined) {
      rules.push(hinted);
      continue;
    }
    const template = templateRule(evidence.entity, field, sources);
    const spelled = composed(field);
    const rule =
      spelled !== undefined &&
      (template === undefined || spellsMore(spelled, template))
        ? spelled
        : template;
    if (rule === undefined) constants.push(field);
    else rules.push(rule);
  }
  const tokens = [...evidence.call.pathValues.values()].filter(
    (value) => value.length > 0,
  );
  const templates = rules.flatMap((rule) =>
    rule.rule === "template" ? [rule.field] : [],
  );
  const literals = rules.flatMap((rule) =>
    rule.rule === "composed"
      ? rule.parts.flatMap((part) => ("text" in part ? [part.text] : []))
      : [],
  );
  const texts = [...constants, ...templates];
  const stranded = strandedCopies(rules, evidence.entity, texts);
  const referenced = new Set([
    ...[...ambiguousSources].flatMap((members) => [...members]),
    ...referencedMembers(
      evidence.call.body,
      evidence.entity,
      constants,
      evidence.named ?? (() => []),
    ),
    ...instantMembers(evidence.call.body, evidence.entity, constants),
    ...constants.flatMap((field) => {
      const from = refusedSlugs.get(field);
      return from === undefined ? [] : [from];
    }),
  ]);
  const pinned = unreferenced(
    rules,
    pinnedEchoes(evidence.entity, evidence.call.body, evidence.type),
  );
  const stored = storedMembers(
    rules.filter((rule) => !stranded.has(rule.field)),
    evidence.entity,
  );
  const blank = Object.entries(evidence.call.body).flatMap(([member, sent]) =>
    isBlankValue(sent) ? [{ member, sent }] : [],
  );
  const shaped = bodyOf(
    evidence.call.body,
    new Set(
      [...stored].filter(
        (member) => !referenced.has(member) && !pinned.has(member),
      ),
    ),
    Object.keys(evidence.call.body).filter(
      (member) => !isBlankValue(evidence.call.body[member]),
    ),
  );
  return {
    rules,
    body: blank.length === 0 ? shaped : { ...shaped, blank },
    tied:
      ambiguousPath ||
      [
        ...[...constants, ...templates].map((field) =>
          ownMember(evidence.entity, field)!,
        ),
        ...literals,
      ].some((text) => tokens.some((token) => containsDelimited(text, token))),
  };
};

const echoedSlugs = (body: JsonObject, echoed: Iterable<string>): SlugIndex => {
  const slugs = slugIndex();
  for (const member of echoed) {
    const sent = ownMember(body, member);
    if (typeof sent === "string") addSlugs(slugs, member, sent, true);
  }
  return slugs;
};

const keptReference = (
  evidence: UpdateEvidence,
  field: string,
  known: Extract<FieldRule, { rule: "reference" }> | undefined,
): FieldRule | undefined => {
  if (known === undefined || evidence.named === undefined) return undefined;
  const shown = referenceRule(
    field,
    ownMember(evidence.after, field),
    evidence.call.body,
    evidence.named,
  );
  return shown?.member === known.member && shown.type === known.type
    ? known
    : undefined;
};

export const explainUpdate = (
  evidence: UpdateEvidence,
): {
  readonly rules: FieldRule[];
  readonly body: WriteBody;
  readonly unexplained: string[];
  readonly unstamped: string[];
} => {
  const { body } = evidence.call;
  const knownEntities = [evidence.before, ...evidence.others];
  const rules: FieldRule[] = [];
  const echoed = new Set<string>();
  const unexplained: string[] = [];
  const defaults: { readonly member: string; readonly value: JsonValue }[] = [];
  const generated = new Set<string>();
  let identity: string | null = null;
  const submitted = Object.keys(body);
  const submittedSlugs = echoedSlugs(
    body,
    submitted.filter((member) =>
      same(ownMember(evidence.after, member), body[member]),
    ),
  );
  const held = submitted.filter(
    (member) =>
      member !== evidence.idField && heldClock(evidence, member, body[member]!),
  );
  for (const [member, sent] of Object.entries(body)) {
    if (member === evidence.idField) {
      if (scalarText(sent) === evidence.id) identity = member;
      else if (
        !same(
          ownMember(evidence.after, member),
          ownMember(evidence.before, member),
        )
      )
        unexplained.push(member);
      continue;
    }
    if (!Object.hasOwn(evidence.after, member)) continue;
    const inferred = sentRule(evidence, member, held, submittedSlugs);
    const rule =
      inferred === "ambiguous-slug"
        ? undefined
        : heldSlugRule(inferred, body, knownEntities);
    if (rule === undefined) {
      unexplained.push(member);
      continue;
    }
    rules.push(rule);
    if (rule.rule === "echo") echoed.add(member);
    else if (rule.rule !== "constant") generated.add(member);
  }
  if (evidence.readFields !== undefined) {
    const readFields = new Set(evidence.readFields);
    for (const field of Object.keys(evidence.before))
      if (readFields.has(field) && !Object.hasOwn(evidence.after, field))
        unexplained.push(field);
  }
  const references = new Map<
    string,
    Extract<FieldRule, { rule: "reference" }>
  >();
  for (const rule of evidence.references ?? [])
    if (!references.has(rule.field)) references.set(rule.field, rule);
  const shownFields = new Set(evidence.shown);
  const slugs = echoedSlugs(body, echoed);
  const actorCandidates: string[] = [];
  for (const field of Object.keys(evidence.after)) {
    if (
      Object.hasOwn(body, field) ||
      (!Object.hasOwn(evidence.before, field) && !shownFields.has(field))
    )
      continue;
    if (
      same(ownMember(evidence.before, field), ownMember(evidence.after, field))
    ) {
      const kept = keptReference(evidence, field, references.get(field));
      if (kept !== undefined) rules.push(kept);
      else if (!isBlankValue(evidence.after[field]))
        actorCandidates.push(field);
      continue;
    }
    if (
      emptySpellings(
        ownMember(evidence.before, field),
        ownMember(evidence.after, field),
      )
    )
      continue;
    const inferred = changeRule(evidence, field, slugs);
    if (inferred === "ambiguous-slug") {
      unexplained.push(field);
      continue;
    }
    const rule = heldSlugRule(inferred, body, knownEntities);
    if (rule !== undefined) rules.push(rule);
    else if (
      evidence.method === "PUT" &&
      isBlankValue(ownMember(evidence.after, field)) &&
      !isBlankValue(ownMember(evidence.before, field))
    )
      defaults.push({ member: field, value: evidence.after[field]! });
    else unexplained.push(field);
  }
  for (const rule of rules) {
    if (rule.rule === "reference") echoed.add(rule.member);
    if (rule.rule === "stamp") actorCandidates.push(rule.field);
  }
  unexplained.push(...unexplainedRenewals(rules, evidence));
  const pinned = unreferenced(rules, pinnedEchoes(evidence.after, body));
  const shaped = bodyOf(
    Object.fromEntries(
      Object.entries(body).filter(([member]) => member !== identity),
    ),
    new Set([...echoed, ...generated].filter((member) => !pinned.has(member))),
    evidence.method === "PUT"
      ? Object.keys(body).filter((member) => member !== identity)
      : [],
  );
  const stale = new Set(staleActorFields(actorCandidates, shaped.accepted));
  const valid =
    stale.size === 0 ? rules : rules.filter((rule) => !stale.has(rule.field));
  valid.push(...pairedStamps(evidence, valid));
  return {
    rules: valid,
    body: {
      ...shaped,
      identity,
      ...(defaults.length === 0 ? {} : { defaults }),
    },
    unexplained: [...unexplained, ...stale],
    unstamped: sameSecondClocks(evidence),
  };
};

export const responseShapeOf = (
  ordinal: number,
  body: JsonValue | undefined,
  empty: boolean,
  entity: { readonly idField: string; readonly id: string },
): WriteResponse => {
  if (empty) return { ordinal, shape: "empty", pointer: null };
  if (body === undefined) return { ordinal, shape: "recorded", pointer: null };
  const candidates = locateItems(body, entity.id, entity.idField);
  if (candidates.length > 1)
    return { ordinal, shape: "recorded", pointer: null };
  const located = candidates[0];
  if (located !== undefined)
    return { ordinal, shape: "entity", pointer: located.pointer };
  if (scalarText(body) === entity.id)
    return { ordinal, shape: "identity", pointer: "" };
  if (isObject(body)) {
    const members = Object.entries(body).filter(
      ([, value]) => scalarText(value) === entity.id,
    );
    if (members.length === 1)
      return {
        ordinal,
        shape: "identity",
        pointer: pointerTo(members[0]![0]),
      };
  }
  return { ordinal, shape: "recorded", pointer: null };
};

const compareClockReadings = (
  left: ClockReading,
  right: ClockReading,
): number => left.ms - right.ms || left.subMillisecond - right.subMillisecond;

export const compareValues = (
  left: JsonValue | undefined,
  right: JsonValue | undefined,
): number | undefined => {
  const [a, b] = [integerOf(left), integerOf(right)];
  if (a !== undefined && b !== undefined) return a - b;
  const [c, d] = [readClock(left), readClock(right)];
  if (c !== undefined && d !== undefined) return compareClockReadings(c, d);
  return typeof left === "string" && typeof right === "string"
    ? compare(left, right)
    : undefined;
};

export const orderedBy = (
  members: readonly JsonObject[],
  field: string,
  direction: "ascending" | "descending",
  ties: "allow" | "reject" = "reject",
): boolean =>
  members.every((member, index) => {
    if (index === 0) return true;
    const order = compareValues(
      ownMember(members[index - 1]!, field),
      ownMember(member, field),
    );
    return (
      order !== undefined &&
      ((ties === "allow" && order === 0) ||
        (direction === "ascending" ? order < 0 : order > 0))
    );
  });

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export const randomIdentities = (
  members: readonly JsonObject[],
  idField: string,
  clocks: readonly string[],
): boolean => {
  const ids = members.map(
    (member) => scalarText(ownMember(member, idField)) ?? "",
  );
  if (ids.length > 0 && ids.every((id) => UUID_V4.test(id))) return true;
  if (members.length < 2 || clocks.length === 0) return false;
  const byId = members.toSorted(
    (left, right) =>
      compareValues(ownMember(left, idField), ownMember(right, idField)) ?? 0,
  );
  return clocks.every((clock) => {
    const values = byId.flatMap((member) => {
      const reading = readClock(ownMember(member, clock));
      return reading === undefined ? [] : [reading];
    });
    return values.some((value, index) => {
      if (index === 0) return false;
      return compareClockReadings(values[index - 1]!, value) > 0;
    });
  });
};

export const insertCandidates = (
  members: readonly JsonObject[],
  fields: readonly string[],
  placing: { readonly random?: string; readonly created?: JsonObject } = {},
): InsertRule[] => {
  const sorted: InsertRule[] = [];
  if (members.length >= 2)
    for (const field of fields)
      for (const direction of ["ascending", "descending"] as const)
        if (orderedBy(members, field, direction))
          sorted.push({ rule: "sorted", field, direction });
  const byRandom = (rule: InsertRule) =>
    rule.rule === "sorted" && rule.field === placing.random;
  const early = sorted.filter((rule) => !byRandom(rule));
  const { created } = placing;
  const tied =
    created !== undefined &&
    new Set(early.map((rule) => insertIndex(rule, members, created))).size > 1;
  return [
    ...(tied ? [] : early),
    { rule: "last" },
    ...(tied ? early : []),
    ...sorted.filter(byRandom),
    { rule: "first" },
  ];
};

export const insertIndex = (
  rule: InsertRule,
  members: readonly JsonObject[],
  fields: JsonObject,
): number => {
  if (rule.rule !== "sorted") return rule.rule === "first" ? 0 : members.length;
  const index = members.findIndex((member) => {
    const order = compareValues(
      ownMember(fields, rule.field),
      ownMember(member, rule.field),
    );
    return (
      order !== undefined &&
      (rule.direction === "ascending" ? order < 0 : order > 0)
    );
  });
  return index < 0 ? members.length : index;
};

export const resortedMembers = <
  Entity extends { readonly id: string; readonly fields: JsonObject },
>(
  rule: Extract<InsertRule, { rule: "sorted" }>,
  members: readonly Entity[],
  writes: readonly { readonly before: Entity; readonly after: Entity }[],
): Entity[] => {
  const order = [...members];
  for (const { before, after } of writes) {
    const at = order.findIndex((member) => member.id === before.id);
    if (at < 0) continue;
    order.splice(at, 1);
    const moved = !same(
      ownMember(before.fields, rule.field),
      ownMember(after.fields, rule.field),
    );
    order.splice(
      moved
        ? insertIndex(
            rule,
            order.map((member) => member.fields),
            after.fields,
          )
        : at,
      0,
      after,
    );
  }
  return order;
};

export const documentPointerOf = (
  value: JsonValue,
  body: JsonObject,
): string | undefined => {
  const members = Object.keys(body);
  const candidates: [string, JsonValue][] = [
    ["", value],
    ...(isObject(value)
      ? Object.entries(value).map(([name, item]): [string, JsonValue] => [
          pointerTo(name),
          item,
        ])
      : []),
  ];
  let best: { readonly pointer: string; readonly shared: number } | undefined;
  for (const [pointer, candidate] of candidates) {
    if (!isObject(candidate)) continue;
    const shared = members.filter((member) =>
      Object.hasOwn(candidate, member),
    ).length;
    if (shared > 0 && (best === undefined || shared > best.shared))
      best = { pointer, shared };
  }
  return best?.pointer;
};
