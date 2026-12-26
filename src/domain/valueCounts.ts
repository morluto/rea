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

export const consumeCount = <Key>(counts: Map<Key, number>, key: Key) => {
  const remaining = counts.get(key) ?? 0;
  if (remaining === 0) return false;
  if (remaining === 1) counts.delete(key);
  else counts.set(key, remaining - 1);
  return true;
};

export const samplesContained = <Key>(
  samples: readonly Key[],
  complete: readonly Key[],
): boolean => {
  const counts = countValues(complete);
  return samples.every((sample) => consumeCount(counts, sample));
};
