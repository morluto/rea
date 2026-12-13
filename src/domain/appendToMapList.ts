/** Append in observation order, keeping the array held by existing readers. */
export const appendToMapList = <Key, Value>(
  map: Map<Key, Value[]>,
  key: NoInfer<Key>,
  value: NoInfer<Value>,
): void => {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
};

/** Group by the selected key in observation order, omitting unresolved keys. */
export const groupByNonNullKey = <Item>(
  items: Iterable<Item>,
  keyFor: (item: Item) => string | null,
): ReadonlyMap<string, readonly Item[]> => {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const key = keyFor(item);
    if (key !== null) appendToMapList(groups, key, item);
  }
  return groups;
};
