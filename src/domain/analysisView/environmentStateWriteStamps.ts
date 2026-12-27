import { appendToMapList } from "../appendToMapList.js";
import type { JsonValue } from "../jsonValue.js";
import { err, ok, type Result } from "../result.js";
import {
  ownMember,
  setOwnMember,
  IDENTITY_NAMES,
  isObject,
  same,
  scalarText,
  type JsonObject,
} from "./environmentStateRules.js";
import {
  laterObservation,
  type ObservationSearch,
} from "./environmentStateWriteObserve.js";
import { singleQueryValues } from "../recordedTransportUrl.js";
import { queryKey } from "./environmentStateCheckedLines.js";
import type { FieldRule, WriteBody } from "./environmentStateWriteRules.js";
import {
  containsDelimited,
  someJsonScalar,
  isUuid,
  readClock,
  formatClock,
  sequenceNumber,
  spelledLike,
  type ClockFormat,
} from "../environment/environmentStateWriteValues.js";

const CLOCK_WINDOW_MS = 10 * 60_000;

const NESTED_WINDOW_MS = 2_000;

const TRUNCATION_MS = 1_000;

const OPAQUE_TOKEN = /^[A-Za-z0-9_-]{16,64}$/u;

const CHANGED_BY: ReadonlySet<string> = new Set([
  "modified",
  "updated",
  "edited",
  "changed",
]);

const REFERENCE_WORDS: ReadonlySet<string> = new Set(["id", "ids", "name"]);

const DERIVED_TEXT_MIN = 8;

const STATE_WORD = /^[a-z][a-z_-]{0,23}$/u;

export const isClockNear = (
  value: JsonValue,
  startMs: number | undefined,
): boolean => {
  const clock = readClock(value);
  return (
    clock !== undefined &&
    startMs !== undefined &&
    Math.abs(clock.ms - startMs) <= CLOCK_WINDOW_MS
  );
};

export const isOpaqueToken = (
  value: JsonValue | undefined,
  exemplar?: JsonValue,
): value is string =>
  typeof value === "string" &&
  OPAQUE_TOKEN.test(value) &&
  /[0-9]/u.test(value) &&
  /[A-Za-z]/u.test(value) &&
  (exemplar === undefined ||
    (typeof exemplar === "string" && exemplar.length === value.length)) &&
  !isUuid(value) &&
  readClock(value) === undefined;

export const envelopeOf = (
  body: JsonValue | undefined,
): { readonly member: string; readonly object: JsonObject } | undefined => {
  if (!isObject(body)) return undefined;
  const members = Object.keys(body);
  const wrapped =
    members.length === 1 ? ownMember(body, members[0]!) : undefined;
  return Array.isArray(wrapped) && wrapped.length === 1 && isObject(wrapped[0]!)
    ? { member: members[0]!, object: wrapped[0] }
    : undefined;
};

export const unenveloped = (
  body: JsonValue | undefined,
  envelope: string | undefined,
): JsonValue | undefined => {
  if (envelope === undefined) return body;
  const wrapped = envelopeOf(body);
  return wrapped?.member === envelope ? wrapped.object : undefined;
};

export const plannedBody = (
  body: JsonValue | undefined,
  plan: { readonly built: boolean; readonly envelope: string | undefined },
  knownField: (member: string) => boolean,
): { readonly object: JsonObject; readonly envelope?: string } | undefined => {
  const wrapped = plan.built ? undefined : envelopeOf(body);
  const envelope = plan.built
    ? plan.envelope
    : wrapped !== undefined && !knownField(wrapped.member)
      ? wrapped.member
      : undefined;
  const object = unenveloped(body, envelope);
  return object !== undefined && isObject(object)
    ? { object, ...(envelope === undefined ? {} : { envelope }) }
    : undefined;
};

export const sameQuery = (
  left: string | null | undefined,
  right: string | null | undefined,
): boolean => {
  const key = queryKey(left);
  return key !== undefined && key === queryKey(right);
};

export const validatePinnedQuery = (
  recorded: string | null | undefined,
  call: ReadonlyMap<string, string>,
): Result<void, string> => {
  const values = singleQueryValues(recorded ?? undefined);
  if (
    values !== undefined &&
    [...call].every(([name, value]) => values.get(name) === value)
  )
    return ok(undefined);
  const spelled = [...(values ?? [])]
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  return err(
    `takes only the query its recording sent (${spelled === "" ? "none" : spelled}).`,
  );
};

const sharedBesides = (
  field: string,
  object: JsonObject,
  members: readonly string[],
  others: readonly JsonObject[],
): boolean => {
  const clocks = new Set(members);
  const held = others.flatMap((other) => {
    const value = ownMember(other, field);
    return value !== undefined && isObject(value) ? [value] : [];
  });
  return (
    held.length > 0 &&
    held.every((other) =>
      [...new Set([...Object.keys(other), ...Object.keys(object)])].every(
        (key) =>
          clocks.has(key)
            ? readClock(ownMember(other, key)) !== undefined &&
              !same(ownMember(other, key), ownMember(object, key))
            : same(ownMember(other, key), ownMember(object, key)),
      ),
    )
  );
};

const nestedRule = (
  field: string,
  object: JsonObject,
  members: readonly string[],
  others: readonly JsonObject[],
): FieldRule | undefined => {
  const formats = new Set(
    members.map((key) =>
      JSON.stringify(readClock(ownMember(object, key))?.format),
    ),
  );
  return members.length > 0 &&
    formats.size === 1 &&
    sharedBesides(field, object, members, others)
    ? {
        field,
        rule: "nested-clock",
        members: [...members],
        format: readClock(ownMember(object, members[0]!))!.format,
      }
    : undefined;
};

export const nestedClockRule = (
  field: string,
  values: { readonly before: JsonValue | undefined; readonly after: JsonValue },
  evidence: {
    readonly startMs: number | undefined;
    readonly others: readonly JsonObject[];
  },
): FieldRule | undefined => {
  const { before, after } = values;
  if (before === undefined || !isObject(before) || !isObject(after))
    return undefined;
  const changed = [
    ...new Set([...Object.keys(before), ...Object.keys(after)]),
  ].filter((key) => !same(ownMember(before, key), ownMember(after, key)));
  return changed.every(
    (key) =>
      Object.hasOwn(after, key) && isClockNear(after[key]!, evidence.startMs),
  )
    ? nestedRule(field, after, changed, evidence.others)
    : undefined;
};

export const createdNestedClock = (
  field: string,
  value: JsonValue,
  evidence: {
    readonly startMs: number | undefined;
    readonly type: readonly JsonObject[];
  },
): FieldRule | undefined => {
  const { startMs } = evidence;
  if (!isObject(value) || startMs === undefined) return undefined;
  const members = Object.keys(value).filter(
    (key) => readClock(value[key]) !== undefined,
  );
  const stamped = members.every((key) => {
    const ms = readClock(ownMember(value, key))!.ms;
    return ms >= startMs - TRUNCATION_MS && ms <= startMs + NESTED_WINDOW_MS;
  });
  return stamped ? nestedRule(field, value, members, evidence.type) : undefined;
};

export const readSpellsCoarser = (
  written: JsonValue | undefined,
  read: JsonValue | undefined,
): boolean => {
  const [value, stored] = [readClock(written), readClock(read)];
  return (
    value?.format.kind === "iso" &&
    stored?.format.kind === "iso" &&
    stored.format.fraction < value.format.fraction &&
    same({ ...stored.format, fraction: 0 }, { ...value.format, fraction: 0 })
  );
};

export const readSpelledClocks = (
  rules: readonly FieldRule[],
  written: JsonObject,
  read: JsonObject | undefined,
): JsonObject => {
  if (read === undefined) return written;
  const fields = { ...written };
  for (const rule of rules) {
    if (rule.rule !== "clock") continue;
    const answered = ownMember(written, rule.field);
    const shown = ownMember(read, rule.field);
    if (!readSpellsCoarser(answered, shown)) continue;
    const clock = readClock(answered)!;
    const spelled = formatClock(
      clock.ms,
      readClock(shown)!.format,
      clock.subMillisecond,
    );
    if (spelled !== undefined) setOwnMember(fields, rule.field, spelled);
  }
  return fields;
};

export const stampedBy = (
  value: JsonValue | undefined,
  format: ClockFormat,
  startMs: number | undefined,
): boolean => {
  const clock = readClock(value);
  return (
    clock !== undefined &&
    startMs !== undefined &&
    same(clock.format, format) &&
    clock.ms >= startMs - TRUNCATION_MS &&
    clock.ms <= startMs + NESTED_WINDOW_MS
  );
};

const largestAt = (
  objects: readonly JsonObject[],
  member: string,
  exemplar: JsonValue | undefined,
): number | undefined => {
  let largest: number | undefined;
  for (const object of objects) {
    const value = sequenceNumber(ownMember(object, member), exemplar);
    if (value !== undefined && (largest === undefined || value > largest))
      largest = value;
  }
  return largest;
};

export const heldObjects = (
  entities: readonly JsonObject[],
  field: string,
): JsonObject[] =>
  entities.flatMap((entity) => {
    const value = ownMember(entity, field);
    return value !== undefined && isObject(value) ? [value] : [];
  });

export const nextMadeCount = (
  objects: readonly JsonObject[],
  count: { readonly member: string; readonly start: number },
  exemplar: JsonValue | undefined,
): number => {
  const largest = largestAt(objects, count.member, exemplar);
  return Math.max(
    largest === undefined ? count.start : largest + 1,
    count.start,
  );
};

export const createdMadeObject = (
  field: string,
  value: JsonValue,
  evidence: {
    readonly startMs: number | undefined;
    readonly type: readonly JsonObject[];
    readonly entity: JsonObject;
    readonly idField: string;
  },
): FieldRule | undefined => {
  const { startMs } = evidence;
  if (!isObject(value) || startMs === undefined) return undefined;
  const keys = Object.keys(value);
  const clocks = keys.filter((key) => {
    const ms = readClock(value[key])?.ms;
    return (
      ms !== undefined &&
      ms >= startMs - TRUNCATION_MS &&
      ms <= startMs + NESTED_WINDOW_MS
    );
  });
  const format =
    clocks.length === 0 ? undefined : readClock(value[clocks[0]!])!.format;
  if (
    format === undefined ||
    clocks.some((key) => !same(readClock(value[key])!.format, format))
  )
    return undefined;
  const id = scalarText(ownMember(evidence.entity, evidence.idField));
  const varying = new Set(clocks);
  const own = keys.filter(
    (key) =>
      !varying.has(key) && id !== undefined && scalarText(value[key]) === id,
  );
  for (const key of own) varying.add(key);
  const held = heldObjects(evidence.type, field);
  const counts = keys.flatMap((key) => {
    if (varying.has(key)) return [];
    const integer = sequenceNumber(value[key]);
    const largest = largestAt(held, key, value[key]);
    return integer !== undefined &&
      largest !== undefined &&
      integer === largest + 1
      ? [{ member: key, start: integer }]
      : [];
  });
  for (const { member } of counts) varying.add(member);
  const alike = held.every((object) =>
    [...new Set([...Object.keys(object), ...keys])].every(
      (key) =>
        varying.has(key) || same(ownMember(object, key), ownMember(value, key)),
    ),
  );
  return alike
    ? { field, rule: "made-object", clocks, format, own, counts }
    : undefined;
};

export const madeObjectValue = (
  base: JsonValue | undefined,
  rule: Extract<FieldRule, { rule: "made-object" }>,
  clock: JsonValue,
  next: (count: { readonly member: string; readonly start: number }) => number,
): Result<JsonValue, string> => {
  if (base === undefined || !isObject(base))
    return err(`The plan holds no ${rule.field} object to make.`);
  const made: JsonObject = { ...base };
  for (const member of rule.clocks) setOwnMember(made, member, clock);
  for (const count of rule.counts)
    setOwnMember(
      made,
      count.member,
      spelledLike(ownMember(base, count.member) ?? "", next(count)),
    );
  return ok(made);
};

export const nestedClockValue = (
  base: JsonValue | undefined,
  rule: Extract<FieldRule, { rule: "nested-clock" }>,
  clock: JsonValue,
): Result<JsonValue, string> =>
  base !== undefined && isObject(base)
    ? ok({
        ...base,
        ...Object.fromEntries(rule.members.map((member) => [member, clock])),
      })
    : err(`The entity holds no ${rule.field} object for the write to stamp.`);

export const createdToken = (
  field: string,
  entity: JsonObject,
  type: readonly JsonObject[],
): "independent" | "linked" | undefined => {
  const value = ownMember(entity, field);
  if (
    !isOpaqueToken(value) ||
    type.length === 0 ||
    !type.every(
      (member) =>
        ownMember(member, field) !== value &&
        isOpaqueToken(ownMember(member, field), value),
    )
  )
    return undefined;
  if (
    Object.entries(entity).some(
      ([other, held]) =>
        other !== field &&
        (held === value ||
          (typeof held === "object" &&
            held !== null &&
            containsDelimited(held, value))),
    )
  )
    return "linked";
  return "independent";
};

export interface ChangeEvidence {
  readonly before: JsonObject;
  readonly after: JsonObject;
  readonly call: { readonly body: JsonObject };
  readonly others: readonly JsonObject[];
}

export const freshToken = (
  evidence: ChangeEvidence,
  field: string,
): boolean => {
  const before = ownMember(evidence.before, field);
  const after = ownMember(evidence.after, field);
  return (
    isOpaqueToken(after, before) &&
    isOpaqueToken(before) &&
    before !== after &&
    !containsDelimited(evidence.call.body, after) &&
    !Object.entries(evidence.after).some(
      ([name, value]) => name !== field && containsDelimited(value, after),
    ) &&
    !evidence.others.some((other) => containsDelimited(other, after))
  );
};

const wordsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((word) => word.length > 0);

const referentOf = (name: string): string => {
  const words = wordsOf(name);
  while (words.length > 1 && REFERENCE_WORDS.has(words.at(-1)!)) words.pop();
  return words.join(" ");
};

const creatorOf = (field: string): string | undefined => {
  const words = wordsOf(field);
  const at = words[0] === "last" ? 1 : 0;
  return CHANGED_BY.has(words[at] ?? "") && words[at + 1] === "by"
    ? ["created", ...words.slice(at + 1)].join(" ")
    : undefined;
};

const stampReferent = (name: string): string =>
  referentOf(name).replace(/^last /u, "");

export const staleActorFields = (
  fields: readonly string[],
  accepted: readonly string[],
): string[] => {
  const actors = new Set<string>();
  for (const member of accepted) {
    const actor = stampReferent(member);
    if (creatorOf(member) !== undefined || actor === "created by")
      actors.add(actor);
  }
  return actors.size === 0
    ? []
    : fields.filter((field) => actors.has(stampReferent(field)));
};

export const requireStampMembers = (
  body: WriteBody,
  rules: readonly FieldRule[],
): void => {
  if (body.fixed.length === 0) return;
  const actors = new Set<string>();
  for (const rule of rules)
    if (rule.rule === "stamp") actors.add(stampReferent(rule.field));
  if (actors.size === 0) return;
  const required = new Set(body.required);
  for (const { member } of body.fixed)
    if (!required.has(member) && actors.has(stampReferent(member)))
      body.required.push(member);
};

export const stampRule = (
  evidence: ChangeEvidence,
  field: string,
): FieldRule | undefined => {
  const after = ownMember(evidence.after, field);
  const creator = creatorOf(field);
  if (typeof after !== "string" || after.length === 0 || creator === undefined)
    return undefined;
  return Object.entries(evidence.before).some(
    ([other, value]) => value === after && wordsOf(other).join(" ") === creator,
  )
    ? { field, rule: "stamp", value: after }
    : undefined;
};

export const pairedStamps = (
  evidence: ChangeEvidence,
  rules: readonly FieldRule[],
): FieldRule[] => {
  const stamps = rules.filter((rule) => rule.rule === "stamp");
  if (stamps.length === 0) return [];
  const ruled = new Set(rules.map((rule) => rule.field));
  const targets = stamps.map((rule) => referentOf(rule.field));
  const requested = new Set(targets);
  const creators = new Map<string, JsonValue[]>();
  for (const [name, value] of Object.entries(evidence.before))
    appendToMapList(creators, wordsOf(name).join(" "), value);
  const pairs = new Map<string, FieldRule[]>();
  for (const [field, value] of Object.entries(evidence.after)) {
    if (ruled.has(field) || value === null) continue;
    const creator = creatorOf(field);
    if (creator === undefined) continue;
    const key = referentOf(field);
    if (
      requested.has(key) &&
      creators.get(creator)?.some((held) => same(held, value))
    )
      appendToMapList(pairs, key, { field, rule: "stamp", value });
  }
  return targets.flatMap((key) => pairs.get(key) ?? []);
};

const textOf = (value: JsonValue | undefined): string | undefined =>
  typeof value === "string"
    ? value
        .replace(/<[^>]*>/gu, " ")
        .replace(/\s+/gu, " ")
        .trim()
    : undefined;

export const derivedRule = (
  evidence: ChangeEvidence,
  field: string,
): FieldRule | undefined => {
  const after = ownMember(evidence.after, field);
  if (after === undefined || readClock(after) !== undefined) return undefined;
  const { body } = evidence.call;
  const unstored = Object.keys(body).filter(
    (member) =>
      !Object.hasOwn(evidence.after, member) &&
      !Object.hasOwn(evidence.before, member),
  );
  const text =
    unstored.length === 1 ? textOf(ownMember(body, unstored[0]!)) : undefined;
  return text !== undefined &&
    text.length >= DERIVED_TEXT_MIN &&
    someJsonScalar(after, (value) => String(value).includes(text))
    ? {
        field,
        rule: "derived",
        value: after,
        from: ownMember(evidence.before, field) ?? null,
        member: unstored[0]!,
      }
    : undefined;
};

export const stampProblem = (
  rules: readonly FieldRule[],
  before: JsonObject,
  sent: JsonObject,
): string | undefined => {
  for (const rule of rules) {
    if (
      rule.rule === "derived" &&
      Object.hasOwn(sent, rule.member) &&
      !same(ownMember(before, rule.field) ?? null, rule.from)
    )
      return `Member ${rule.member} is accepted only on an entity whose ${rule.field} is as the recorded call found it, since the application derives ${rule.field} from it.`;
    if (rule.rule === "held-clock" && !Object.hasOwn(sent, rule.field))
      return `Member ${rule.field} must be sent with the value the entity holds, as the recorded call did.`;
    if (
      rule.rule === "held-clock" &&
      !same(ownMember(sent, rule.field), ownMember(before, rule.field))
    )
      return `Member ${rule.field} must repeat the value the entity holds, as the recorded call did.`;
  }
  return undefined;
};

const nestedIdentities = (entity: JsonObject): Map<string, Set<string>> => {
  const index = new Map<string, Set<string>>();
  for (const [field, nested] of Object.entries(entity)) {
    if (!isObject(nested)) continue;
    const texts = IDENTITY_NAMES.flatMap((name) => {
      const text = scalarText(ownMember(nested, name));
      return text === undefined ? [] : [text];
    });
    if (texts.length === 0) continue;
    const stem = referentOf(field);
    index.set(stem, new Set([...(index.get(stem) ?? []), ...texts]));
  }
  return index;
};

const stateOf = (
  entity: JsonObject,
  member: string,
  value: JsonValue,
  type: readonly JsonObject[],
): boolean => {
  if (typeof value !== "string" || !STATE_WORD.test(value)) return false;
  const held = type.flatMap((other) =>
    Object.hasOwn(other, member) ? [JSON.stringify(other[member])] : [],
  );
  if (new Set(held).size === held.length) return false;
  const others = type.filter(
    (other) => Object.hasOwn(other, member) && !same(other[member], value),
  );
  const unset = (held: JsonValue | undefined) => (held ?? null) === null;
  return (
    others.length > 0 &&
    Object.keys(entity).some(
      (field) =>
        field !== member &&
        others.every(
          (other) =>
            unset(ownMember(other, field)) !== unset(ownMember(entity, field)),
        ),
    )
  );
};

export const pinnedEchoes = (
  entity: JsonObject,
  body: JsonObject,
  type?: readonly JsonObject[],
): Set<string> => {
  const nested = nestedIdentities(entity);
  const namesNested = (member: string, value: JsonValue): boolean => {
    const text = scalarText(value);
    return (
      text !== undefined && nested.get(referentOf(member))?.has(text) === true
    );
  };
  return new Set(
    Object.entries(body).flatMap(([member, value]) =>
      namesNested(member, value) ||
      (type !== undefined && stateOf(entity, member, value, type))
        ? [member]
        : [],
    ),
  );
};

export const restampedFields = (
  search: ObservationSearch,
  target: Parameters<typeof laterObservation>[1],
  shown: JsonObject,
  rules: readonly FieldRule[],
): JsonObject => {
  const nested = rules.flatMap((rule) =>
    rule.rule === "nested-clock" ? [rule] : [],
  );
  if (nested.length === 0) return shown;
  const later = laterObservation(search, target);
  const fields = { ...shown };
  for (const rule of nested) {
    const read = storedRestamp(
      ownMember(shown, rule.field),
      ownMember(later?.object, rule.field),
      rule.members,
    );
    if (read !== undefined) setOwnMember(fields, rule.field, read);
  }
  return fields;
};

export const storedRestamp = (
  own: JsonValue | undefined,
  read: JsonValue | undefined,
  members: readonly string[],
): JsonValue | undefined => {
  if (own === undefined || read === undefined) return undefined;
  if (!isObject(own) || !isObject(read)) return undefined;
  const clocks = new Set(members);
  for (const key of new Set([...Object.keys(own), ...Object.keys(read)])) {
    if (!clocks.has(key)) {
      if (!same(ownMember(own, key), ownMember(read, key))) return undefined;
      continue;
    }
    const [written, stored] = [
      readClock(ownMember(own, key)),
      readClock(ownMember(read, key)),
    ];
    if (
      written === undefined ||
      stored === undefined ||
      Math.abs(written.ms - stored.ms) > NESTED_WINDOW_MS
    )
      return undefined;
  }
  return read;
};
