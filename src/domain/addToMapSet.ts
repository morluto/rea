/** Add a value in observation order, keeping the set held by existing readers. */
export const addToMapSet = <Key, Value>(
  map: Map<Key, Set<Value>>,
  key: NoInfer<Key>,
  value: NoInfer<Value>,
): void => {
  const values = map.get(key);
  if (values === undefined) map.set(key, new Set([value]));
  else values.add(value);
};
