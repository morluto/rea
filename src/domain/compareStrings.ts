/** Ascending lexicographic order by UTF-16 code unit, as Array.prototype.sort expects. */
export const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;
