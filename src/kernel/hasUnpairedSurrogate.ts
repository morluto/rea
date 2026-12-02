/** A Unicode-mode match treats a valid surrogate pair as one code point. */
export const hasUnpairedSurrogate = (value: string): boolean =>
  /[\uD800-\uDFFF]/u.test(value);
