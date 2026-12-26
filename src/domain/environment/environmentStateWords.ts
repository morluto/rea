export const identifierWords = (text: string): string[] =>
  text
    .split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/u)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());

export const normalizedFieldName = (name: string): string => {
  const lower = name.toLowerCase();
  const key = lower.replace(/[^\p{L}\p{M}\p{N}\p{So}\p{Sc}]/gu, "");
  if (key === "id" && lower.endsWith("_id")) return `${lower.slice(0, -3)}id`;
  return key || name;
};
