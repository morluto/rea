import { digestCanonicalValue } from "./canonicalDigest.js";
import type { NotExcerpt } from "./excerpt.js";

export const compactStringIdentityKey = <Value extends string>(
  value: NotExcerpt<Value>,
): string => {
  const prefix = "value-sha256:";
  const digestKey = `${prefix}${digestCanonicalValue(value, "String identity")}`;
  return value.length <= digestKey.length && !value.startsWith(prefix)
    ? value
    : digestKey;
};
