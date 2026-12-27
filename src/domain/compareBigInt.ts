/** Ascending order for bigint keys, as Array.prototype.sort expects. */
export const compareBigInt = (left: bigint, right: bigint): number =>
  left < right ? -1 : left > right ? 1 : 0;
