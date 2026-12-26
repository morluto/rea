import { jsonParts } from "../../domain/jsonSerialization.js";
import { consumeCount, countValues } from "../../domain/valueCounts.js";
import { ellipsisExcerpt } from "../../domain/excerpt.js";
import { escapeJsonPointerToken } from "../../domain/jsonPointer.js";
import type { JsonObject } from "../../domain/analysisView/environmentStateRules.js";
import { identifierCharacterClasses } from "../../domain/analysisView/environmentManifestSpelling.js";
import type { FieldRule } from "../../domain/analysisView/environmentStateWriteRules.js";
import { matchesClockFormat } from "../../domain/environment/environmentStateWriteClockFormats.js";
import {
  composedPartText,
  composedValue,
} from "../../domain/analysisView/environmentStateWriteComposed.js";
import {
  likeGeneratedInteger,
  isUuid,
  readClock,
  type ClockFormat,
  type ClockReading,
} from "../../domain/environment/environmentStateWriteValues.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import type { ReplayedBody } from "./environmentSource.js";
import {
  ID_FIELD,
  IDENTITY_FIELD,
  keyedByLearnedIds,
  pairElements,
  type IdMap,
} from "./environmentCompareIds.js";
import { compareIdentifierList } from "./environmentCompareListIds.js";
import { isRecord } from "../../kernel/isRecord.js";

export const DIFFERENCE_CATEGORIES = [
  "status",
  "missing-field",
  "extra-field",
  "value",
  "length",
  "order",
  "clock-format",
  "refused",
  "not-served",
  "no-tool",
  "unmapped-id",
] as const;
export type DifferenceCategory = (typeof DIFFERENCE_CATEGORIES)[number];

export interface Difference {
  readonly category: DifferenceCategory;
  readonly pointer: string;
  readonly live?: string;
  readonly env?: string;
}

export interface Normalised {
  ids: number;
  clocks: number;
  generated: number;
  large_bodies: number;
  unobserved_bodies: number;
}

export const STEP_DIFFERENCE_LIMIT = 20;
const VALUE_CHARS = 120;
const TIME_FIELD =
  /(?:^|[_-])(?:at|time|date|timestamp|created|updated|modified)$/iu;
const TIME_FIELD_CAMEL =
  /(?:At|Time|Date|Timestamp|Created|Updated|Modified)$/u;

const shown = (value: JsonValue | undefined): string => {
  if (value === undefined) return "<absent>";
  let text = "";
  for (const part of jsonParts(value)) {
    text += part.slice(0, VALUE_CHARS + 1 - text.length);
    if (text.length > VALUE_CHARS) break;
  }
  return ellipsisExcerpt(text, VALUE_CHARS);
};

const formatKey = (format: ClockFormat): string =>
  format.kind === "epoch"
    ? `epoch-${format.unit}`
    : `iso${format.separator}${String(format.fraction)}${format.zone === "" ? "" : format.zone === "Z" ? "Z" : "offset"}`;

const clockReading = (
  value: JsonValue,
  key: string | undefined,
): ClockReading | undefined => {
  if (
    typeof value === "number" &&
    (key === undefined ||
      (!TIME_FIELD.test(key) && !TIME_FIELD_CAMEL.test(key)))
  )
    return undefined;
  return readClock(value);
};

const characterClasses = (text: string): string =>
  [...identifierCharacterClasses(text)].sort().join("");

interface Generation {
  readonly rule: FieldRule;
  readonly pointer: string;
}

const generatedPair = (
  live: string | number,
  env: string | number,
  generation: Generation | undefined,
): boolean => {
  if (generation === undefined) return false;
  const { rule, pointer } = generation;
  if (
    rule.rule === "unique" &&
    pointer === "" &&
    likeGeneratedInteger(live, env)
  )
    return true;
  if (typeof live !== "string" || typeof env !== "string") return false;
  if (rule.rule === "renewed")
    return rule.pointers.includes(pointer) && isUuid(live) && isUuid(env);
  if (pointer !== "") return false;
  if (
    rule.rule === "unique" ||
    (rule.rule === "identity" && rule.generator === "uuid")
  )
    return isUuid(live) && isUuid(env);
  if (rule.rule !== "sequence" && rule.rule !== "identity") return false;
  return (
    live.length === env.length &&
    live.length >= 8 &&
    /\d/u.test(live) &&
    /\d/u.test(env) &&
    characterClasses(live) === characterClasses(env)
  );
};

interface ComparisonPosition {
  readonly key?: string;
  readonly own?: boolean;
  readonly clockKey?: string | undefined;
}

class Differ {
  readonly #rules: ReadonlyMap<string, FieldRule>;
  readonly #composedRules: readonly Extract<FieldRule, { rule: "composed" }>[];
  readonly #generatedToEnv = new Map<string, string>();
  readonly #generatedToLive = new Map<string, string>();
  readonly differences: Difference[] = [];
  readonly normalised: Normalised = {
    ids: 0,
    clocks: 0,
    generated: 0,
    large_bodies: 0,
    unobserved_bodies: 0,
  };

  constructor(
    readonly map: IdMap,
    readonly entity: {
      readonly scope: string | undefined;
      readonly at: string;
      readonly identity: boolean;
      readonly rules: readonly FieldRule[];
    },
  ) {
    this.#rules = new Map(entity.rules.map((rule) => [rule.field, rule]));
    this.#composedRules = entity.rules.filter(
      (rule) => rule.rule === "composed",
    );
  }

  add(difference: Difference): void {
    this.differences.push(difference);
  }

  addValues(
    pointer: string,
    live: JsonValue | undefined,
    env: JsonValue | undefined,
    category: "value" | "clock-format" = "value",
  ): void {
    this.add({ category, pointer, live: shown(live), env: shown(env) });
  }

  #pairGenerated(
    live: string | number,
    env: string | number,
    rule: FieldRule,
  ): boolean {
    const uuid =
      rule.rule === "unique" ||
      rule.rule === "renewed" ||
      (rule.rule === "identity" && rule.generator === "uuid");
    const identity = (value: string | number) =>
      typeof value === "number"
        ? `number:${String(value)}`
        : uuid
          ? `uuid:${value.toLowerCase()}`
          : `string:${value}`;
    const liveKey = identity(live);
    const envKey = identity(env);
    const knownEnv = this.#generatedToEnv.get(liveKey);
    const knownLive = this.#generatedToLive.get(envKey);
    if (
      (knownEnv !== undefined && knownEnv !== envKey) ||
      (knownLive !== undefined && knownLive !== liveKey)
    )
      return false;
    this.#generatedToEnv.set(liveKey, envKey);
    this.#generatedToLive.set(envKey, liveKey);
    return true;
  }

  #inCollection(
    pointer: string,
    at: Pick<ComparisonPosition, "key" | "own">,
  ): boolean {
    return (
      (this.entity.identity && pointer === this.entity.at) ||
      (at.own === true && at.key !== undefined && IDENTITY_FIELD.test(at.key))
    );
  }

  #reassigned(
    value: JsonValue,
    pointer: string,
    at: Pick<ComparisonPosition, "key" | "own">,
  ): boolean {
    if (typeof value !== "string" && typeof value !== "number") return false;
    if (!this.#inCollection(pointer, at)) return false;
    const mapped = this.map.env(value, this.entity.scope);
    return mapped !== undefined && String(mapped) !== String(value);
  }

  scalar(
    live: JsonValue,
    env: JsonValue,
    pointer: string,
    at: ComparisonPosition = {},
    generation?: Generation,
  ): void {
    const key = at.clockKey ?? at.key;
    const liveClock = clockReading(live, key);
    const envClock = clockReading(env, key);
    const generatedMatch =
      generation !== undefined &&
      (typeof live === "string" || typeof live === "number") &&
      (typeof env === "string" || typeof env === "number") &&
      liveClock === undefined &&
      envClock === undefined &&
      !this.map.hasLive(live) &&
      !this.map.hasEnv(env) &&
      generatedPair(live, env, generation)
        ? this.#pairGenerated(live, env, generation.rule)
        : undefined;
    if (live === env) {
      if (generatedMatch === false || this.#reassigned(live, pointer, at))
        this.addValues(pointer, live, env);
      return;
    }
    const field = at.key;
    if (
      (typeof live === "string" || typeof live === "number") &&
      (typeof env === "string" || typeof env === "number")
    ) {
      const mapsAsId =
        (field !== undefined && ID_FIELD.test(field)) ||
        this.#inCollection(pointer, at) ||
        (typeof live === "string" &&
          field !== undefined &&
          this.map.isStateReference(live, field));
      const mapped = mapsAsId
        ? this.map.env(
            live,
            this.#inCollection(pointer, at) ? this.entity.scope : undefined,
          )
        : undefined;
      if (mapped !== undefined && String(mapped) === String(env)) {
        this.normalised.ids += 1;
        return;
      }
      if (liveClock !== undefined && envClock !== undefined) {
        const rule = generation?.pointer === "" ? generation.rule : undefined;
        const format =
          rule?.rule === "clock" || rule?.rule === "held-clock"
            ? rule.format
            : undefined;
        const matches =
          format?.kind === "iso" && format.trimmed === true
            ? matchesClockFormat(format, liveClock) &&
              matchesClockFormat(format, envClock)
            : formatKey(liveClock.format) === formatKey(envClock.format);
        if (matches) this.normalised.clocks += 1;
        else this.addValues(pointer, live, env, "clock-format");
        return;
      }
      if (generatedMatch === true) {
        this.normalised.generated += 1;
        return;
      }
    }
    this.addValues(pointer, live, env);
  }

  array(
    live: JsonValue[],
    env: JsonValue[],
    pointer: string,
    at: ComparisonPosition,
    generation: Generation | undefined,
  ): void {
    const own = pointer === this.entity.at;
    const clockKey = at.clockKey ?? at.key;
    const ids = compareIdentifierList(
      live,
      env,
      at.key,
      this.map,
      own || at.own === true ? this.entity.scope : undefined,
    );
    if (ids === undefined && this.sameItems(live, env, pointer)) {
      if (generation !== undefined)
        for (const [index, item] of live.entries())
          this.scalar(
            item,
            item,
            `${pointer}/${String(index)}`,
            { own, clockKey },
            { ...generation, pointer: `${generation.pointer}/*` },
          );
      return;
    }
    const pairs =
      ids === undefined
        ? pairElements(live, env)
        : live.flatMap((_, index) => {
            const right =
              ids.survivors.get(index) ?? ids.replacements.get(index);
            return right === undefined ? [] : [[index, right] as const];
          });
    if (live.length !== env.length || pairs.length !== live.length)
      this.add({
        category: "length",
        pointer,
        live: `${String(live.length)} items`,
        env: `${String(env.length)} items (${String(pairs.length)} paired)`,
      });
    const envOrder = pairs.map(([, right]) => right);
    if (
      ids?.reordered ??
      envOrder.some((right, index) => index > 0 && right < envOrder[index - 1]!)
    )
      this.add({ category: "order", pointer });
    for (const [left, right] of pairs) {
      const liveValue = live[left]!;
      const envValue = env[right]!;
      const atItem = `${pointer}/${String(left)}`;
      if (ids?.survivors.has(left) && liveValue !== envValue) {
        this.normalised.ids += 1;
        continue;
      }
      if (ids?.replacements.has(left) && ids.hasMapping.has(left)) {
        this.addValues(atItem, liveValue, envValue);
        continue;
      }
      this.value(
        liveValue,
        envValue,
        atItem,
        {
          own,
          clockKey,
        },
        generation === undefined
          ? undefined
          : { ...generation, pointer: `${generation.pointer}/*` },
      );
    }
  }

  sameItems(live: JsonValue[], env: JsonValue[], pointer: string): boolean {
    if (live.length !== env.length) return false;
    let sameOrder = true;
    for (let i = 0; i < live.length; i += 1) {
      const a = live[i]!;
      const b = env[i]!;
      if (
        (a !== null && typeof a === "object") ||
        (b !== null && typeof b === "object")
      )
        return false;
      if (a !== b) sameOrder = false;
    }
    if (sameOrder) return true;
    const counts = countValues(live);
    for (const item of env) if (!consumeCount(counts, item)) return false;
    this.add({ category: "order", pointer });
    return true;
  }

  object(
    live: JsonObject,
    env: JsonObject,
    pointer: string,
    own = false,
    generation?: Generation,
  ): void {
    const self = own || pointer === this.entity.at;
    const keyed = keyedByLearnedIds(live, env, this.map);
    const envKey = (key: string): string => {
      const mapped = keyed
        ? this.map.env(key, self ? this.entity.scope : undefined)
        : undefined;
      return mapped !== undefined && Object.hasOwn(env, String(mapped))
        ? String(mapped)
        : key;
    };
    const matched = new Set<string>();
    const composed =
      self && this.#composedRules.length > 0
        ? { agreed: new Set<string>(), fields: new Map<string, string>() }
        : undefined;
    for (const [key, value] of Object.entries(live)) {
      const child = `${pointer}/${escapeJsonPointerToken(key)}`;
      const other = envKey(key);
      if (!Object.hasOwn(env, other) || matched.has(other))
        this.add({
          category: "missing-field",
          pointer: child,
          live: shown(value),
        });
      else {
        matched.add(other);
        const rule = self ? this.#rules.get(key) : undefined;
        if (rule?.rule === "composed" && composed !== undefined) {
          composed.fields.set(key, other);
          continue;
        }
        const before = this.differences.length;
        this.value(
          value,
          env[other]!,
          child,
          {
            key,
            own: self,
            keyed: self && keyed,
          },
          rule !== undefined
            ? { rule, pointer: "" }
            : generation === undefined
              ? undefined
              : {
                  ...generation,
                  pointer: `${generation.pointer}/${escapeJsonPointerToken(key)}`,
                },
        );
        if (this.differences.length === before) composed?.agreed.add(key);
      }
    }
    if (composed !== undefined) {
      for (const rule of this.#composedRules) {
        const other = composed.fields.get(rule.field);
        if (other === undefined) continue;
        const coherent =
          composedValue(rule.parts, live) === live[rule.field] &&
          composedValue(rule.parts, env) === env[other];
        if (
          coherent &&
          rule.parts.every(
            (part) =>
              !("from" in part) ||
              composed.agreed.has(part.from) ||
              composedPartText(part, live) === composedPartText(part, env),
          )
        ) {
          composed.agreed.add(rule.field);
          if (live[rule.field] !== env[other]) this.normalised.generated += 1;
        } else
          this.addValues(
            `${pointer}/${escapeJsonPointerToken(rule.field)}`,
            live[rule.field],
            env[other],
          );
      }
    }
    for (const [key, value] of Object.entries(env))
      if (!matched.has(key))
        this.add({
          category: "extra-field",
          pointer: `${pointer}/${escapeJsonPointerToken(key)}`,
          env: shown(value),
        });
  }

  value(
    live: JsonValue,
    env: JsonValue,
    pointer: string,
    at: ComparisonPosition & { readonly keyed?: boolean } = {},
    generation?: Generation,
  ): void {
    if (Array.isArray(live) && Array.isArray(env))
      this.array(live, env, pointer, at, generation);
    else if (isRecord(live) && isRecord(env))
      this.object(
        live,
        env,
        pointer,
        at.own === true && (at.key === undefined || at.keyed === true),
        generation,
      );
    else if (
      Array.isArray(live) ||
      Array.isArray(env) ||
      isRecord(live) ||
      isRecord(env)
    )
      this.addValues(pointer, live, env);
    else this.scalar(live, env, pointer, at, generation);
  }
}

export interface Answer {
  readonly status: number | null;
  readonly body: ReplayedBody;
  readonly unobserved?: boolean;
}

export const compareAnswers = (
  live: Answer,
  env: Answer,
  map: IdMap,
  entity: {
    readonly scope?: string;
    readonly at?: string;
    readonly identity?: boolean;
    readonly rules?: readonly FieldRule[];
  } = {},
): { readonly differences: Difference[]; readonly normalised: Normalised } => {
  const differ = new Differ(map, {
    scope: entity.scope,
    at: entity.at ?? "",
    identity: entity.identity === true,
    // optional-fact-default: a caller-selected comparison option, not an observation.
    rules: entity.rules ?? [],
  });
  if (live.status !== env.status)
    differ.add({
      category: "status",
      pointer: "",
      live: String(live.status),
      env: String(env.status),
    });
  if (
    live.body.kind === "cut" ||
    (live.body.kind === "base64" && !live.body.whole)
  )
    differ.normalised.large_bodies += 1;
  else if (live.unobserved === true) differ.normalised.unobserved_bodies += 1;
  else if (
    (live.body.kind === "none" &&
      env.body.kind === "json" &&
      env.body.value === null) ||
    (env.body.kind === "none" &&
      live.body.kind === "json" &&
      live.body.value === null)
  ) {
    // The existing answer contract treats an absent body and JSON null alike.
  } else if (live.body.kind === "base64" || env.body.kind === "base64") {
    const bytes = (body: ReplayedBody): Buffer | undefined => {
      if (body.kind === "base64") return Buffer.from(body.encoded, "base64");
      if (body.kind === "text") return Buffer.from(body.text, "utf8");
      return undefined;
    };
    const liveBytes = bytes(live.body);
    const envBytes = bytes(env.body);
    if (
      liveBytes === undefined ||
      envBytes === undefined ||
      !liveBytes.equals(envBytes)
    )
      differ.addValues("", live.body, env.body);
  } else if (live.body.kind !== env.body.kind)
    differ.addValues("", live.body, env.body);
  else if (live.body.kind === "json" && env.body.kind === "json")
    differ.value(live.body.value, env.body.value, "");
  else if (live.body.kind === "text" && env.body.kind === "text")
    differ.value(live.body.text, env.body.text, "");
  return { differences: differ.differences, normalised: differ.normalised };
};
