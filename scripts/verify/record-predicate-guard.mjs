export const recordPredicateCounts = (content) => {
  const predicate = (parameter) =>
    String.raw`typeof\s+${parameter}\s*===\s*["']object["']\s*&&\s*${parameter}\s*!==\s*null\s*&&\s*!Array\.isArray\(\s*${parameter}\s*\)`;
  const arrow = new RegExp(
    String.raw`\bconst\s+[\w$]+\s*=\s*\(\s*([\w$]+)[^)]*\)\s*(?::[^=]+)?=>\s*(?:${predicate("\\1")}\s*(?=;|\})|\{\s*return\s+${predicate("\\1")}\s*;?\s*\})`,
    "gu",
  );
  const declaration =
    /\bfunction\s+[\w$]+\s*\(\s*([\w$]+)[^)]*\)\s*(?::[^{]+)?\{\s*return\s+typeof\s+\1\s*===\s*["']object["']\s*&&\s*\1\s*!==\s*null\s*&&\s*!Array\.isArray\(\1\)\s*(?=;|\})/gu;
  return {
    named: [...content.matchAll(/\b(?:const|function)\s+isRecord\b/gu)].length,
    bodies:
      [...content.matchAll(arrow)].length +
      [...content.matchAll(declaration)].length,
  };
};
