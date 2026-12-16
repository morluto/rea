/** List the names of set bits in the order declared by a 32-bit flag table. */
export const flagNames = <Name extends string>(
  word: number,
  bits: Iterable<readonly [number, Name]>,
): Name[] => {
  const names: Name[] = [];
  for (const [mask, name] of bits) if ((word & mask) !== 0) names.push(name);
  return names;
};
