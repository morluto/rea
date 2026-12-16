const KEY = String.raw`(?:name|type|cmd|command|tag)`;
const PLAIN = String.raw`\(?\s*(\w+)\s*(?::[^)=]*)?\)?\s*=>\s*\1\.${KEY}\s*===`;
const DESTRUCTURED = String.raw`\(\s*\{[^}]*?\b(${KEY})\b(?!\s*:)[^}]*\}\s*(?::[^)]*)?\)\s*=>\s*\1\s*===`;
const FIND = String.raw`\.find(?:Last)?\(\s*`;
const FILTER = String.raw`\.filter\(\s*`;

const PATTERNS = [PLAIN, DESTRUCTURED].map((predicate) => ({
  find: new RegExp(FIND + predicate, "gu"),
  filter: new RegExp(FILTER + predicate, "gu"),
}));

const literalEnd = (content, start) => {
  const quote = content[start];
  for (let index = start + 1; index < content.length; index += 1) {
    if (content[index] === "\\") index += 1;
    else if (content[index] === quote) return index;
  }
  return -1;
};

export const closingParen = (content, open) => {
  let depth = 0;
  for (let index = open; index < content.length; index += 1) {
    const character = content[index];
    if (character === '"' || character === "'" || character === "`") {
      index = literalEnd(content, index);
      if (index < 0) return -1;
    } else if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
};

const skipSpace = (content, index) => {
  while (index < content.length && /\s/u.test(content[index])) index += 1;
  return index;
};

const indexesFirstResult = (content, open) => {
  let end = closingParen(content, open);
  if (end < 0) return false;
  end = skipSpace(content, end);
  if (content.startsWith(".map(", end)) {
    end = closingParen(content, end + ".map".length);
    if (end < 0) return false;
    end = skipSpace(content, end);
  }
  return content.startsWith("[0]", end);
};

export const countKeyedFirstMatches = (content) => {
  let total = 0;
  for (const { find, filter } of PATTERNS) {
    for (const _match of content.matchAll(find)) total += 1;
    for (const match of content.matchAll(filter))
      if (indexesFirstResult(content, match.index + ".filter".length))
        total += 1;
  }
  return total;
};
