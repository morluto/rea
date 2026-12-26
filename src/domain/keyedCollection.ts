import { err, ok, type Result } from "./result.js";

export type TableKey = string | number;

export interface KeyedEntry<T, K extends TableKey = string> {
  readonly key: K;
  readonly ordinal: number;
  readonly value: T;
}

export interface Keyed<T, K extends TableKey = string> {
  readonly entries: readonly KeyedEntry<T, K>[];
  readonly duplicates: readonly K[];
}

export interface DuplicateKey<K extends TableKey = string> {
  readonly kind: "duplicate";
  readonly key: K;
  readonly ordinals: readonly number[];
}

export const keyedBy = <T, K extends TableKey = string>(
  values: Iterable<T>,
  keyOf: (value: T) => K | null | undefined,
): Keyed<T, K> => {
  const entries: KeyedEntry<T, K>[] = [];
  const seen = new Set<K>();
  const duplicates = new Set<K>();
  for (const value of values) {
    const key = keyOf(value);
    if (key === undefined || key === null) continue;
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
    entries.push({ key, ordinal: entries.length, value });
  }
  return { entries, duplicates: [...duplicates] };
};

export const uniqueKeyed = <T, K extends TableKey>(
  keyed: Keyed<T, K>,
  key: K,
): Result<T | undefined, DuplicateKey<K>> => {
  const matches = keyed.entries.filter((entry) => entry.key === key);
  if (matches.length > 1)
    return err({
      kind: "duplicate",
      key,
      ordinals: matches.map(({ ordinal }) => ordinal),
    });
  return ok(matches[0]?.value);
};

export const allKeyed = <T, K extends TableKey>(
  keyed: Keyed<T, K>,
  key: K,
): readonly T[] =>
  keyed.entries.flatMap((entry) => (entry.key === key ? [entry.value] : []));

export const firstKeyed = <T, K extends TableKey>(
  keyed: Keyed<T, K>,
  key: K,
  precedence: string,
): T | undefined => {
  if (precedence.trim() === "")
    throw new TypeError("A keyed precedence must state its format rule");
  return keyed.entries.find((entry) => entry.key === key)?.value;
};
