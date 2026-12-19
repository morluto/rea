const limitName = String.raw`\w*(?:Limit|Budget|Exhausted|Exceeded)\w*`;
const localLimitClass = new RegExp(
  String.raw`(?:\bclass\s+${limitName}|\b(?:const|let|var)\s+${limitName}\s*=\s*class(?:\s+[A-Za-z_$][\w$]*)?)\s*(?:<[^{]*?>)?\s*extends\s+(?:Error|BinaryResourceFailure)\b`,
  "gu",
);

/** @param {string} content */
export const localLimitErrorClassCount = (content) =>
  content.match(localLimitClass)?.length ?? 0;
