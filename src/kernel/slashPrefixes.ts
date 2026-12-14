/** Prefixes ending before each slash, shortest first, including an empty prefix for a leading slash. */
export const slashPrefixes = (text: string): string[] => {
  const prefixes: string[] = [];
  for (let at = text.indexOf("/"); at >= 0; at = text.indexOf("/", at + 1))
    prefixes.push(text.slice(0, at));
  return prefixes;
};
