import { tokenize } from "./source-tokens.mjs";

const KEY = String.raw`(?:name|type|cmd|command|tag)`;
const PLAIN = String.raw`\(?\s*(\w+)\s*(?::[^)=]*)?\)?\s*=>\s*\1\.${KEY}\s*===`;
const DESTRUCTURED = String.raw`\(\s*\{[^}]*?\b(${KEY})\b(?!\s*:)[^}]*\}\s*(?::[^)]*)?\)\s*=>\s*\1\s*===`;
const FIND = String.raw`\.find(?:Last)?\(\s*`;
const FILTER = String.raw`\.filter\(\s*`;

const PATTERNS = [PLAIN, DESTRUCTURED].map((predicate) => ({
  find: new RegExp(FIND + predicate, "gu"),
  filter: new RegExp(FILTER + predicate, "gu"),
}));

const parenthesisPairs = (content) => {
  const pairs = new Map();
  const open = [];
  for (const token of tokenize(content).tokens) {
    if (token.kind !== "punct") continue;
    if (token.text === "(") open.push(token.start);
    else if (token.text === ")") {
      const start = open.pop();
      if (start !== undefined) pairs.set(start, token.start + 1);
    }
  }
  return pairs;
};

export const closingParen = (content, open) =>
  parenthesisPairs(content).get(open) ?? -1;

const skipSpace = (content, index) => {
  while (index < content.length && /\s/u.test(content[index])) index += 1;
  return index;
};

const indexesFirstResult = (content, open, pairs) => {
  let end = pairs.get(open);
  if (end === undefined) return false;
  end = skipSpace(content, end);
  if (content.startsWith(".map(", end)) {
    end = pairs.get(end + ".map".length);
    if (end === undefined) return false;
    end = skipSpace(content, end);
  }
  return content.startsWith("[0]", end);
};

export const countKeyedFirstMatches = (content) => {
  let total = 0;
  let pairs;
  for (const { find, filter } of PATTERNS) {
    for (const _match of content.matchAll(find)) total += 1;
    for (const match of content.matchAll(filter)) {
      pairs ??= parenthesisPairs(content);
      if (indexesFirstResult(content, match.index + ".filter".length, pairs))
        total += 1;
    }
  }
  return total;
};
