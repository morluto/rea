export const identifierWords = (text: string): string[] =>
  text
    .split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/u)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
