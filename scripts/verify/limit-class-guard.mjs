const localLimitClass =
  /\bclass\s+\w*(?:Limit|Budget|Exhausted|Exceeded)\w*\s*(?:<[^{]*?>)?\s*extends\s+(?:Error|BinaryResourceFailure)\b/gu;

/** @param {string} content */
export const localLimitErrorClassCount = (content) =>
  content.match(localLimitClass)?.length ?? 0;
