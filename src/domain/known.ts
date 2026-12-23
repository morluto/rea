export type Known<T> =
  | { readonly known: true; readonly value: T }
  | { readonly known: false; readonly reason: string };

export const known = <T>(value: T): Known<T> => ({ known: true, value });

export const unknownBecause = (reason: string): Known<never> => ({
  known: false,
  reason,
});

export const sumKnownCounts = (
  counts: readonly Known<number>[],
): Known<number> => {
  let total = 0;
  for (const count of counts) {
    if (!count.known) return count;
    total += count.value;
  }
  return known(total);
};

export const knownOrNull = <T, R>(
  fact: Known<T>,
  read: (value: T) => R,
): R | null => (fact.known ? read(fact.value) : null);
