export const incrementCount = <Key>(
  counts: Map<Key, number>,
  key: Key,
): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1);
};

export const countValues = <Key>(values: Iterable<Key>): Map<Key, number> => {
  const counts = new Map<Key, number>();
  for (const value of values) incrementCount(counts, value);
  return counts;
};

export const samplesContained = <Key>(
  samples: readonly Key[],
  complete: readonly Key[],
): boolean => {
  const counts = countValues(complete);
  for (const sample of samples) {
    const count = counts.get(sample) ?? 0;
    if (count === 0) return false;
    counts.set(sample, count - 1);
  }
  return true;
};
