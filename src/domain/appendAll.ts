export const appendAll = <T>(target: T[], items: Iterable<T>): T[] => {
  const source = target === items ? [...items] : items;
  for (const item of source) target.push(item);
  return target;
};
