import { escapeJsonPointerToken } from "../../domain/jsonPointer.js";
import type { JsonObject } from "../../domain/analysisView/environmentStateRules.js";
import type { BodyAddress } from "../../domain/analysisView/environmentStateWriteRules.js";
import { isUuid } from "../../domain/environment/environmentStateWriteValues.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import type { ProbeToolCall } from "./environmentCompareMatch.js";
import { isRecord } from "../../kernel/isRecord.js";

export const ID_FIELD = /^(id|uuid|guid)$|(_id|Id|ID|_uuid|Uuid)$/u;

const isScalarId = (value: JsonValue | undefined): value is string | number =>
  (typeof value === "string" && value !== "") ||
  (typeof value === "number" && Number.isFinite(value));

export const IDENTITY_FIELD = /^(id|uuid|guid)$/u;

export class IdMap {
  readonly #toEnv = new Map<string, string | number>();
  readonly #toLive = new Map<string, string | number>();
  readonly #scoped = new Map<
    string,
    { byLive: Map<string, string | number>; envKeys: Set<string> }
  >();
  readonly #scopedLiveKeys = new Set<string>();
  readonly #envValues = new Set<string>();
  readonly #stateReferenceFields = new Map<string, Set<string>>();
  readonly #ambiguousEnvValues = new Set<string>();
  #conflicts = 0;

  learn(
    live: string | number,
    env: string | number,
    scope?: string,
    stateReferenceField?: string,
  ): void {
    const liveKey = String(live);
    const envKey = String(env);
    if (scope !== undefined && !this.#pairScoped(scope, liveKey, env, envKey))
      return;
    if (scope !== undefined && liveKey === envKey) return;
    const known = this.#toEnv.get(liveKey);
    if (known !== undefined) {
      if (String(known) !== envKey) {
        this.#conflicts += 1;
        if (liveKey === envKey) this.#ambiguousEnvValues.add(String(known));
      } else if (stateReferenceField !== undefined)
        this.#noteStateReference(liveKey, stateReferenceField);
      return;
    }
    const knownLive = this.#toLive.get(envKey);
    if (knownLive !== undefined) {
      this.#conflicts += 1;
      if (String(knownLive) === envKey || liveKey === envKey)
        this.#ambiguousEnvValues.add(envKey);
      return;
    }
    this.#toEnv.set(liveKey, env);
    this.#toLive.set(envKey, live);
    this.#envValues.add(envKey);
    if (stateReferenceField !== undefined)
      this.#noteStateReference(liveKey, stateReferenceField);
  }

  #pairScoped(
    scope: string,
    liveKey: string,
    env: string | number,
    envKey: string,
  ): boolean {
    const scoped = this.#scoped.get(scope) ?? {
      byLive: new Map<string, string | number>(),
      envKeys: new Set<string>(),
    };
    const known = scoped.byLive.get(liveKey);
    if (known !== undefined) {
      if (String(known) !== envKey) this.#conflicts += 1;
      return false;
    }
    if (scoped.envKeys.has(envKey)) {
      this.#conflicts += 1;
      return false;
    }
    scoped.byLive.set(liveKey, env);
    this.#scopedLiveKeys.add(liveKey);
    scoped.envKeys.add(envKey);
    this.#scoped.set(scope, scoped);
    this.#envValues.add(envKey);
    return true;
  }

  env(live: string | number, scope?: string): string | number | undefined {
    const liveKey = String(live);
    const scoped =
      scope === undefined
        ? undefined
        : this.#scoped.get(scope)?.byLive.get(liveKey);
    if (scoped !== undefined) return scoped;
    const global = this.#toEnv.get(liveKey);
    return global !== undefined && !this.#ambiguousEnvValues.has(String(global))
      ? global
      : undefined;
  }

  hasLive(value: string | number): boolean {
    const key = String(value);
    return this.#toEnv.has(key) || this.#scopedLiveKeys.has(key);
  }

  hasEnv(value: string | number): boolean {
    return this.#envValues.has(String(value));
  }

  #noteStateReference(value: string, field: string): void {
    const fields = this.#stateReferenceFields.get(value) ?? new Set<string>();
    fields.add(field);
    this.#stateReferenceFields.set(value, fields);
  }

  isStateReference(value: string, field: string): boolean {
    return this.#stateReferenceFields.get(String(value))?.has(field) ?? false;
  }

  get size(): number {
    return [...this.#toEnv].filter(
      ([live, env]) =>
        live !== String(env) && !this.#ambiguousEnvValues.has(String(env)),
    ).length;
  }

  get conflicts(): number {
    return this.#conflicts;
  }
}

const keyCandidates = (items: readonly JsonObject[]): Set<string> => {
  const candidates = new Set<string>();
  const first = items[0];
  if (first === undefined) return candidates;
  for (const key of Object.keys(first)) {
    if (ID_FIELD.test(key)) continue;
    const values = items.map((item) => item[key]);
    if (
      values.every((value) => typeof value === "string" && value !== "") &&
      new Set(values).size === values.length
    )
      candidates.add(key);
  }
  return candidates;
};

interface Pairing {
  readonly pairs: Array<readonly [number, number]>;
  readonly by: "key" | "position" | "unmatched";
}

const pairing = (
  live: readonly JsonValue[],
  env: readonly JsonValue[],
): Pairing => {
  const byPosition = (by: Pairing["by"]): Pairing => ({
    pairs: Array.from(
      { length: Math.min(live.length, env.length) },
      (_, index) => [index, index] as const,
    ),
    by,
  });
  if (!live.every(isRecord) || !env.every(isRecord))
    return byPosition("position");
  const liveItems = live as readonly JsonObject[];
  const envItems = env as readonly JsonObject[];
  const envKeys = keyCandidates(envItems);
  const shared = [...keyCandidates(liveItems)].filter((key) =>
    envKeys.has(key),
  );
  let best: Array<readonly [number, number]> = [];
  for (const key of shared.sort()) {
    const envIndex = new Map(envItems.map((item, index) => [item[key], index]));
    const pairs: Array<readonly [number, number]> = [];
    for (const [index, item] of liveItems.entries()) {
      const match = envIndex.get(item[key]);
      if (match !== undefined) pairs.push([index, match]);
    }
    if (pairs.length > best.length) best = pairs;
  }
  if (best.length > 0) return { pairs: best, by: "key" };
  return byPosition(shared.length > 0 ? "unmatched" : "position");
};

export const pairElements = (
  live: readonly JsonValue[],
  env: readonly JsonValue[],
): Array<readonly [number, number]> => pairing(live, env).pairs;

const keyedByIds = (
  entries: readonly (readonly [string, JsonValue])[],
): boolean =>
  entries.every(
    ([key, value]) =>
      /^\d+$/u.test(key) ||
      isUuid(key) ||
      (isRecord(value) &&
        Object.entries(value).some(
          ([field, held]) =>
            IDENTITY_FIELD.test(field) &&
            isScalarId(held) &&
            String(held) === key,
        )),
  );

export const keyedByLearnedIds = (
  live: JsonObject,
  env: JsonObject,
  map: IdMap,
): boolean => {
  const entries = Object.entries(live);
  if (!entries.some(([key]) => map.hasLive(key))) return false;
  return entries.some(([key]) => Object.hasOwn(env, key))
    ? keyedByIds(entries)
    : entries.every(([, value]) => isRecord(value)) || keyedByIds(entries);
};

const learnKeyedEntries = (
  live: JsonObject,
  env: JsonObject,
  context: LearnContext,
  own: boolean,
  at: string,
): boolean => {
  const liveEntries = Object.entries(live);
  const envEntries = Object.entries(env);
  const shared = liveEntries.filter(([key]) => Object.hasOwn(env, key)).length;
  if (
    liveEntries.length === 0 ||
    envEntries.length === 0 ||
    shared === liveEntries.length ||
    !liveEntries.every(([, value]) => isRecord(value)) ||
    !envEntries.every(([, value]) => isRecord(value))
  )
    return false;
  const paired = pairing(
    liveEntries.map(([, value]) => value),
    envEntries.map(([, value]) => value),
  );
  if (
    paired.by !== "key" ||
    (shared > 0 &&
      (paired.pairs.length !== liveEntries.length ||
        !keyedByIds(liveEntries) ||
        !keyedByIds(envEntries)))
  )
    return false;
  for (const [left, right] of paired.pairs) {
    const [liveKey, liveValue] = liveEntries[left]!;
    const [envKey, envValue] = envEntries[right]!;
    context.map.learn(liveKey, envKey, own ? context.scope : undefined);
    learnAt(liveValue, envValue, context, {
      at: childPointer(at, liveKey),
      own,
    });
  }
  return true;
};

interface LearnContext {
  readonly map: IdMap;
  readonly heldIds: ReadonlySet<string>;
  readonly scope: string | undefined;
  readonly entityAt: string;
  readonly identity: boolean;
}

const childPointer = (at: string, key: string | number): string =>
  `${at}/${escapeJsonPointerToken(String(key))}`;

const learnAt = (
  live: JsonValue | undefined,
  env: JsonValue | undefined,
  context: LearnContext,
  place: { readonly at: string; readonly own: boolean },
): void => {
  if (Array.isArray(live) && Array.isArray(env)) {
    const paired = pairing(live, env);
    if (
      paired.by === "unmatched" ||
      (paired.by === "position" && live.length !== env.length)
    )
      return;
    for (const [left, right] of paired.pairs)
      learnAt(live[left], env[right], context, {
        at: childPointer(place.at, left),
        own: place.at === context.entityAt,
      });
    return;
  }
  if (!isRecord(live) || !isRecord(env)) {
    if (
      context.identity &&
      place.at === context.entityAt &&
      isScalarId(live) &&
      isScalarId(env)
    )
      context.map.learn(live, env, context.scope);
    return;
  }
  const own = place.own || place.at === context.entityAt;
  if (learnKeyedEntries(live, env, context, own, place.at)) return;
  for (const [key, value] of Object.entries(live)) {
    if (!Object.hasOwn(env, key)) continue;
    const other = env[key];
    if (isScalarId(value) && isScalarId(other)) {
      const identifierField = ID_FIELD.test(key);
      if (
        identifierField ||
        (typeof value === "string" &&
          typeof other === "string" &&
          context.heldIds.has(other))
      ) {
        context.map.learn(
          value,
          other,
          own && IDENTITY_FIELD.test(key) ? context.scope : undefined,
          identifierField ? undefined : key,
        );
        continue;
      }
    }
    learnAt(value, other, context, {
      at: childPointer(place.at, key),
      own: false,
    });
  }
};

export const learnIds = (
  live: JsonValue | undefined,
  env: JsonValue | undefined,
  map: IdMap,
  known: {
    readonly heldIds: ReadonlySet<string>;
    readonly scope?: string;
    readonly entityAt?: string;
    readonly identity?: boolean;
  },
): void =>
  learnAt(
    live,
    env,
    {
      map,
      heldIds: known.heldIds,
      scope: known.scope,
      entityAt: known.entityAt ?? "",
      identity: known.identity === true,
    },
    { at: "", own: false },
  );

const translateScalarId = (
  value: JsonValue,
  map: IdMap,
  scope?: string,
): JsonValue => {
  if (!isScalarId(value)) return value;
  const env = map.env(value, scope);
  if (env === undefined) return value;
  return typeof value === "string"
    ? String(env)
    : typeof env === "number"
      ? env
      : value;
};

export const translateValue = (value: JsonValue, map: IdMap): JsonValue => {
  if (Array.isArray(value))
    return value.map((item) => translateValue(item, map));
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        translateValue(item, map),
      ]),
    );
  return translateScalarId(value, map);
};

export interface BulkIds {
  readonly body: string;
  readonly address: BodyAddress;
  readonly idField: string;
  readonly scope: string;
}

const translateBulkBody = (
  body: JsonValue,
  map: IdMap,
  bulk: BulkIds,
): JsonValue => {
  const { address, idField, scope } = bulk;
  const id = (value: JsonValue): JsonValue =>
    translateScalarId(value, map, scope);
  const entries = (value: JsonValue): JsonValue =>
    Array.isArray(value)
      ? value.map((entry) =>
          address.by === "ids"
            ? id(entry)
            : isRecord(entry) && Object.hasOwn(entry, idField)
              ? {
                  ...(translateValue(entry, map) as JsonObject),
                  [idField]: id(entry[idField]!),
                }
              : translateValue(entry, map),
        )
      : translateValue(value, map);
  if (address.member === null) return entries(body);
  return isRecord(body)
    ? Object.fromEntries(
        Object.entries(body).map(([key, value]) => [
          key,
          key === address.member ? entries(value) : translateValue(value, map),
        ]),
      )
    : translateValue(body, map);
};

export const environmentArguments = (
  call: ProbeToolCall,
  map: IdMap,
  bulk?: BulkIds,
): Record<string, JsonValue> => {
  const literal = new Set(call.pathArguments);
  for (const name of call.pagingArguments) literal.add(name);
  return Object.fromEntries(
    Object.entries(call.args).map(([name, value]) => [
      name,
      literal.has(name)
        ? value
        : bulk !== undefined && name === bulk.body
          ? translateBulkBody(value, map, bulk)
          : translateValue(value, map),
    ]),
  );
};

export const translatePath = (
  path: string,
  map: IdMap,
  scopeAt: (index: number) => string | undefined = () => undefined,
  literalAt: (index: number) => boolean = () => false,
): string =>
  path
    .split("/")
    .map((segment, index) => {
      const position = index - 1;
      if (literalAt(position)) return segment;
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        return segment;
      }
      const env =
        decoded === "" ? undefined : map.env(decoded, scopeAt(position));
      return env === undefined ? segment : encodeURIComponent(String(env));
    })
    .join("/");
