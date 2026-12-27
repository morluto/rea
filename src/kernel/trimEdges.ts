export const edgeSpan = (
  value: string,
  predicate: (character: string) => boolean,
): { readonly start: number; readonly end: number } => {
  let start = 0;
  let end = value.length;
  while (start < end && predicate(value[start]!)) start += 1;
  while (end > start && predicate(value[end - 1]!)) end -= 1;
  return { start, end };
};

export const trimTrailing = (
  value: string,
  predicate: (character: string) => boolean,
): string => {
  let end = value.length;
  while (end > 0 && predicate(value[end - 1]!)) end -= 1;
  return end === value.length ? value : value.slice(0, end);
};

export const trimEdges = (
  value: string,
  predicate: (character: string) => boolean,
): string => {
  const { start, end } = edgeSpan(value, predicate);
  return start === 0 && end === value.length ? value : value.slice(start, end);
};
