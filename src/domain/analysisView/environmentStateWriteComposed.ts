import { appendToMapList } from "../appendToMapList.js";
import type { JsonValue } from "../jsonValue.js";
import {
  ownMember,
  same,
  scalarText,
  type JsonObject,
} from "./environmentStateRules.js";
import { COPY_MIN_LENGTH } from "./environmentStateWriteCopies.js";
import { GENERATED } from "./environmentStateWriteGenerated.js";
import type { ComposedPart, FieldRule } from "./environmentStateWriteRules.js";
import {
  joinsAfter,
  joinsBefore,
  readClock,
  slugOf,
  slugSpellings,
  zoneMinutesForFormat,
} from "../environment/environmentStateWriteValues.js";
import {
  CLOCK_PATTERNS,
  clockDigits,
} from "../environment/environmentStateWriteClockFormats.js";

type SourcePart = Exclude<ComposedPart, { readonly text: string }>;

interface Candidate {
  readonly token: string;
  readonly part: SourcePart;
}

const SOURCES: ReadonlySet<FieldRule["rule"]> = new Set([
  ...GENERATED,
  "echo",
  "copy",
  "path",
  "slug",
  "clock",
]);

export const composedPartText = (
  part: ComposedPart,
  fields: JsonObject,
): string | undefined => {
  if ("text" in part) return part.text;
  const value = ownMember(fields, part.from);
  if (part.as === "clock") return clockDigits(value, part.pattern);
  if (part.as === "value") return scalarText(value);
  return typeof value === "string" ? slugOf(value, part.ampersand) : undefined;
};

export const composedValue = (
  parts: readonly ComposedPart[],
  fields: JsonObject,
): string | undefined => {
  let text = "";
  for (const part of parts) {
    const spelled = composedPartText(part, fields);
    if (spelled === undefined) return undefined;
    text += spelled;
  }
  return text;
};

const candidatesOf = (
  field: string,
  value: JsonValue | undefined,
  shortest: number,
): Candidate[] => {
  const candidates: Candidate[] = [];
  const text = scalarText(value);
  if (text !== undefined && text.length >= shortest)
    candidates.push({ token: text, part: { from: field, as: "value" } });
  if (typeof value === "string")
    for (const { slug, ampersand } of slugSpellings(value))
      if (slug !== value && slug.length >= COPY_MIN_LENGTH)
        candidates.push({
          token: slug,
          part: {
            from: field,
            as: "slug",
            ...(ampersand === undefined ? {} : { ampersand }),
          },
        });
  if (readClock(value) !== undefined)
    for (const pattern of CLOCK_PATTERNS) {
      const digits = clockDigits(value, pattern);
      if (digits !== undefined)
        candidates.push({
          token: digits,
          part: { from: field, as: "clock", pattern },
        });
    }
  return candidates;
};

interface CandidateIndex {
  readonly byToken: ReadonlyMap<string, readonly Candidate[]>;
  readonly lengths: readonly number[];
}

const indexed = (candidates: readonly Candidate[]): CandidateIndex => {
  const byToken = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    appendToMapList(byToken, candidate.token, candidate);
  }
  const lengths = [...new Set(candidates.map(({ token }) => token.length))];
  return { byToken, lengths: lengths.sort((left, right) => right - left) };
};

const matchesAt = (
  text: string,
  at: number,
  index: CandidateIndex,
): readonly Candidate[] => {
  if (joinsBefore(text, at)) return [];
  for (const length of index.lengths) {
    if (at + length > text.length || joinsAfter(text, at + length)) continue;
    const matches = index.byToken.get(text.slice(at, at + length));
    if (matches !== undefined) return matches;
  }
  return [];
};

const ampersandWord = (
  parts: readonly ComposedPart[],
  entity: JsonObject,
): ComposedPart[] | undefined => {
  let spelled: ComposedPart[] | undefined;
  for (const [index, part] of parts.entries()) {
    if (!("as" in part) || part.as !== "slug" || part.ampersand !== undefined)
      continue;
    const source = ownMember(entity, part.from);
    if (typeof source === "string" && source.includes("&")) continue;
    spelled ??= parts.slice();
    spelled[index] = { ...part, ampersand: "and" };
  }
  return spelled;
};

const MAX_SEGMENTATIONS = 8;

const segmentations = (
  text: string,
  index: CandidateIndex,
  alike: (left: SourcePart, right: SourcePart) => boolean,
): ComposedPart[][] => {
  let readings: ComposedPart[][] = [[]];
  let literal = "";
  let shown = false;
  for (let at = 0; at < text.length;) {
    const matches = matchesAt(text, at, index);
    if (matches.length === 0) {
      literal += text[at];
      at += 1;
      continue;
    }
    const choices: SourcePart[] = [];
    for (const { part } of matches)
      if (!choices.some((choice) => alike(choice, part))) {
        choices.push(part);
        if (readings.length * choices.length > MAX_SEGMENTATIONS) return [];
      }
    const lead: ComposedPart[] = literal === "" ? [] : [{ text: literal }];
    readings = readings.flatMap((parts) =>
      choices.map((choice) => [...parts, ...lead, choice]),
    );
    literal = "";
    shown = true;
    at += matches[0]!.token.length;
  }
  if (!shown) return [];
  return literal === ""
    ? readings
    : readings.map((parts) => [...parts, { text: literal }]);
};

const samePart = (left: SourcePart, right: SourcePart): boolean =>
  left.from === right.from &&
  left.as === right.as &&
  (left.as !== "clock" ||
    right.as !== "clock" ||
    left.pattern === right.pattern) &&
  (left.as !== "slug" ||
    right.as !== "slug" ||
    left.ampersand === right.ampersand);

const heldSpellings = (
  parts: readonly ComposedPart[],
  field: string,
  held: readonly JsonObject[],
): number | undefined => {
  let agreeing = 0;
  for (const entity of held) {
    if (!Object.hasOwn(entity, field)) continue;
    const spelled = composedValue(parts, entity);
    if (spelled === undefined) continue;
    if (spelled !== entity[field]) return undefined;
    agreeing += 1;
  }
  return agreeing;
};

export const createdComposer = (
  entity: JsonObject,
  rules: readonly FieldRule[],
  held: readonly JsonObject[],
): ((field: string) => FieldRule | undefined) => {
  const zones = new Map(
    rules.flatMap((rule) =>
      rule.rule === "clock"
        ? [
            [
              rule.field,
              rule.format.kind === "iso"
                ? zoneMinutesForFormat(rule.format.zone)
                : 0,
            ] as const,
          ]
        : [],
    ),
  );
  const alike = (left: SourcePart, right: SourcePart): boolean =>
    samePart(left, right) ||
    (left.as === "clock" &&
      right.as === "clock" &&
      left.pattern === right.pattern &&
      zones.has(left.from) &&
      zones.get(left.from) === zones.get(right.from));
  let index: CandidateIndex | undefined;
  return (field) => {
    const text = ownMember(entity, field);
    if (typeof text !== "string") return undefined;
    index ??= indexed(
      rules.flatMap((rule) =>
        SOURCES.has(rule.rule)
          ? candidatesOf(
              rule.field,
              ownMember(entity, rule.field),
              GENERATED.has(rule.rule) ? 1 : COPY_MIN_LENGTH,
            )
          : [],
      ),
    );
    const matchesHeld = (parts: readonly ComposedPart[]) =>
      (heldSpellings(parts, field, held) ?? 0) > 0;
    const fits = segmentations(text, index, alike).flatMap((parts) => {
      if (parts.some((part) => "from" in part && part.from === field))
        return [];
      if (matchesHeld(parts)) return [parts];
      const spelled = ampersandWord(parts, entity);
      return spelled && matchesHeld(spelled) ? [spelled] : [];
    });
    return fits.length === 1
      ? { field, rule: "composed", parts: fits[0]! }
      : undefined;
  };
};

export const composedChange = (
  field: string,
  entity: {
    readonly before: JsonObject;
    readonly after: JsonObject;
    readonly sent: JsonObject;
    readonly idField: string;
    readonly others: readonly JsonObject[];
  },
): FieldRule | undefined => {
  const { before, after, sent, idField } = entity;
  const text = ownMember(after, field);
  if (typeof text !== "string" || typeof ownMember(before, field) !== "string")
    return undefined;
  const known = Object.keys(after).filter(
    (other) =>
      other !== field &&
      (Object.hasOwn(sent, other)
        ? same(sent[other], after[other])
        : Object.hasOwn(before, other) && same(before[other], after[other])),
  );
  const index = indexed(
    known.flatMap((other) =>
      candidatesOf(
        other,
        ownMember(after, other),
        other === idField ? 1 : COPY_MIN_LENGTH,
      ),
    ),
  );
  const fits = segmentations(text, index, samePart).filter(
    (parts) =>
      composedValue(parts, before) === ownMember(before, field) &&
      heldSpellings(parts, field, entity.others) !== undefined,
  );
  return fits.length === 1
    ? { field, rule: "composed", parts: fits[0]! }
    : undefined;
};
