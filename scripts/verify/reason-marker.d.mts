export function unmarkedMatchCount(
  raw: string,
  matches: Iterable<RegExpMatchArray>,
  names: readonly string[],
): number;
export function markedLineNumbers(
  raw: string,
  names: readonly string[],
): Set<number>;
export function isReasonMarker(comment: string, name: string): boolean;
