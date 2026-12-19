const predicate = String.raw`typeof\s+\1\s*===\s*["']object["']\s*&&\s*\1\s*!==\s*null\s*&&\s*!Array\.isArray\(\s*\1\s*\)`;
const arrow = new RegExp(
  String.raw`\bconst\s+[\w$]+\s*=\s*\(\s*([\w$]+)[^)]*\)\s*(?::[^=]+)?=>\s*(?:${predicate}\s*(?=;|\})|\{\s*return\s+${predicate}\s*;?\s*\})`,
  "gu",
);
const bareArrow = new RegExp(
  String.raw`\bconst\s+[\w$]+\s*=\s*([\w$]+)\s*=>\s*(?:${predicate}\s*(?=;|\})|\{\s*return\s+${predicate}\s*;?\s*\})`,
  "gu",
);
const declaration = new RegExp(
  String.raw`\bfunction\s+[\w$]+\s*\(\s*([\w$]+)[^)]*\)\s*(?::[^{]+)?\{\s*return\s+${predicate}\s*(?=;|\})`,
  "gu",
);

export const recordPredicateCounts = (content) => ({
  named: [...content.matchAll(/\b(?:const|function)\s+isRecord\b/gu)].length,
  bodies:
    [...content.matchAll(arrow)].length +
    [...content.matchAll(bareArrow)].length +
    [...content.matchAll(declaration)].length,
});
