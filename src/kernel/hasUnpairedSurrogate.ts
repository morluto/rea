/** A Unicode-mode match treats a valid surrogate pair as one code point. */
const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u;

export const hasUnpairedSurrogate = (value: string): boolean =>
  UNPAIRED_SURROGATE.test(value);

/** UTF-16 code-unit index, or -1 when every surrogate is paired. */
export const unpairedSurrogateIndex = (value: string): number =>
  value.search(UNPAIRED_SURROGATE);
