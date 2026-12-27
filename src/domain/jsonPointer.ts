/** Encode one RFC 6901 reference token. */
export const escapeJsonPointerToken = (token: string): string =>
  token.includes("~") || token.includes("/")
    ? token.replaceAll("~", "~0").replaceAll("/", "~1")
    : token;

export const unescapeJsonPointerToken = (token: string): string =>
  token.includes("~1") || token.includes("~0")
    ? token.replaceAll("~1", "/").replaceAll("~0", "~")
    : token;

/** Check the RFC 6901 string form before interpreting any reference token. */
export const jsonPointerSyntaxProblem = (
  pointer: string,
): "missing-slash" | "invalid-escape" | null => {
  if (pointer === "") return null;
  if (!pointer.startsWith("/")) return "missing-slash";
  return /~(?![01])/u.test(pointer) ? "invalid-escape" : null;
};

export const jsonPointerTokens = (pointer: string): string[] =>
  pointer === ""
    ? []
    : pointer.slice(1).split("/").map(unescapeJsonPointerToken);
