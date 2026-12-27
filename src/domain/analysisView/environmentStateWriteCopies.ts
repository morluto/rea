import { partitionPoint } from "../../kernel/partitionPoint.js";
import { jsonPointerTokens } from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import {
  ownMember,
  scalarText,
  type JsonObject,
  type StateEntity,
} from "./environmentStateRules.js";
import { GENERATED } from "./environmentStateWriteGenerated.js";
import type { FieldRule } from "./environmentStateWriteRules.js";
import {
  delimitedOffsets,
  joinsAfter,
  joinsBefore,
  readClock,
} from "../environment/environmentStateWriteValues.js";

export const COPY_MIN_LENGTH = 8;

export const templateRule = (
  entity: JsonObject,
  field: string,
  sources: readonly FieldRule[],
): FieldRule | undefined => {
  const value = ownMember(entity, field);
  if (typeof value !== "string") return undefined;
  for (const rule of sources) {
    const token = scalarText(ownMember(entity, rule.field));
    const generated = GENERATED.has(rule.rule);
    if (
      rule.field !== field &&
      token !== undefined &&
      token.length >= (generated ? 1 : COPY_MIN_LENGTH) &&
      delimitedOffsets(value, token).length > 0
    )
      return { field, rule: "template", from: rule.field };
  }
  return undefined;
};

export const storedMembers = (
  rules: readonly FieldRule[],
  entity: JsonObject,
): Set<string> =>
  new Set(
    rules.flatMap((rule) => {
      if (rule.rule === "echo") return [rule.field];
      if (rule.rule === "reference") return [rule.member];
      const tokens = rule.rule === "copy" ? jsonPointerTokens(rule.from) : [];
      return tokens.length === 1 && !Object.hasOwn(entity, tokens[0]!)
        ? tokens
        : [];
    }),
  );

const holdersOf = (
  texts: ReadonlyMap<string, string>,
  tokens: ReadonlySet<string>,
): Map<string, Set<string>> => {
  const lengths = [...new Set([...tokens].map((token) => token.length))].sort(
    (left, right) => left - right,
  );
  const holders = new Map<string, Set<string>>();
  for (const [field, text] of texts)
    for (let at = 0; at < text.length; at += 1) {
      if (joinsBefore(text, at)) continue;
      for (const length of lengths) {
        if (at + length > text.length) break;
        if (joinsAfter(text, at + length)) continue;
        const token = text.slice(at, at + length);
        if (tokens.has(token))
          holders.set(token, (holders.get(token) ?? new Set()).add(field));
      }
    }
  return holders;
};

export const strandedCopies = (
  rules: readonly FieldRule[],
  entity: JsonObject,
  texts: readonly string[],
): Set<string> => {
  const rebuilt = new Map(
    rules.flatMap((rule) =>
      rule.rule === "template" ? [[rule.field, rule.from] as const] : [],
    ),
  );
  const sources = rules.flatMap((rule) => {
    const token = scalarText(ownMember(entity, rule.field));
    return (rule.rule === "copy" || rule.rule === "echo") &&
      token !== undefined &&
      token.length >= COPY_MIN_LENGTH
      ? [{ field: rule.field, token }]
      : [];
  });
  const holders = holdersOf(
    new Map(
      texts.flatMap((field) => {
        const value = ownMember(entity, field);
        return typeof value === "string" ? [[field, value] as const] : [];
      }),
    ),
    new Set(sources.map((source) => source.token)),
  );
  return new Set(
    sources.flatMap(({ field, token }) =>
      [...(holders.get(token) ?? [])].some(
        (holder) => holder !== field && rebuilt.get(holder) !== field,
      )
        ? [field]
        : [],
    ),
  );
};

const REFERENCE_NAME = /(?:[a-z0-9]Id|[a-z0-9]ID|_id|_ID)$/;

const STEM_MIN_LENGTH = 3;

const stemOf = (name: string): string =>
  name
    .replace(REFERENCE_NAME, (suffix) => suffix.slice(0, -2))
    .replace(/_$/u, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, "");

const related = (member: string, field: string): boolean => {
  const [left, right] = [stemOf(member), stemOf(field)];
  return (
    Math.min(left.length, right.length) >= STEM_MIN_LENGTH &&
    (left.startsWith(right) || right.startsWith(left))
  );
};

const namedBy = (
  member: string,
  id: string,
  named: (id: string) => readonly StateEntity[],
): readonly StateEntity[] => {
  const candidates = named(id);
  const stem = stemOf(member);
  const scoped = candidates.filter((entity) =>
    entity.type
      .toLowerCase()
      .replace(/[^a-z0-9]/gu, "")
      .includes(stem),
  );
  return scoped.length > 0 ? scoped : candidates;
};

export const referencedMembers = (
  body: JsonObject,
  entity: JsonObject,
  texts: readonly string[],
  named: (id: string) => readonly StateEntity[],
): Set<string> => {
  const members = new Set<string>();
  for (const [member, sent] of Object.entries(body)) {
    const id = scalarText(sent);
    if (
      id === undefined ||
      (id.length < COPY_MIN_LENGTH && !REFERENCE_NAME.test(member))
    )
      continue;
    const referenced = namedBy(member, id, named).filter(
      (other) => other.fields !== entity,
    );
    if (referenced.length === 0) continue;
    const repeats = (field: string): boolean => {
      const value = ownMember(entity, field);
      return (
        typeof value === "string" &&
        value.length >= COPY_MIN_LENGTH &&
        !REFERENCE_NAME.test(field) &&
        referenced.some((other) =>
          Object.entries(other.fields).some(
            ([key, text]) =>
              key !== field && !REFERENCE_NAME.test(key) && text === value,
          ),
        )
      );
    };
    if (texts.some((field) => related(member, field) && repeats(field)))
      members.add(member);
  }
  return members;
};

const DERIVED_INSTANT_MS = 2 * 86_400_000;

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const instantOf = (value: JsonValue | undefined): number | undefined => {
  if (typeof value !== "string") return undefined;
  return readClock(DATE_ONLY.test(value) ? `${value}T00:00:00Z` : value)?.ms;
};

export const instantMembers = (
  body: JsonObject,
  entity: JsonObject,
  constants: readonly string[],
): Set<string> => {
  const instants = constants.flatMap((field) => {
    const at = instantOf(ownMember(entity, field));
    return at === undefined ? [] : [{ field, at }];
  });
  const members = new Set<string>();
  if (instants.length === 0) return members;
  instants.sort((a, b) => a.at - b.at);
  for (const [member, sent] of Object.entries(body)) {
    const ms = instantOf(sent);
    if (ms === undefined) continue;
    const first = partitionPoint(
      instants.length,
      (index) => instants[index]!.at < ms - DERIVED_INSTANT_MS,
    );
    for (let index = first; index < instants.length; index++) {
      const { at, field } = instants[index]!;
      if (at > ms + DERIVED_INSTANT_MS) break;
      if (related(member, field)) {
        members.add(member);
        break;
      }
    }
  }
  return members;
};
