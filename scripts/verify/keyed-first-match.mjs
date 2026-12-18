import { tokenize } from "./source-tokens.mjs";

const KEY = String.raw`(?:name|type|cmd|command|tag)`;
const RIGHT_KEY_BOUNDARY = String.raw`(?![\w$]|\s*(?:\?\.|[.([+*/%<>-]|(?:in|instanceof)\b))`;
const compareKey = (key) =>
  String.raw`(?:${key}\s*===|[\w$?.]+\s*===\s*${key}${RIGHT_KEY_BOUNDARY})`;
const PLAIN = String.raw`\(?\s*(\w+)\s*(?::[^)=]*)?\)?\s*=>\s*${compareKey(String.raw`\1\??\.${KEY}`)}`;
const DESTRUCTURED = String.raw`\(\s*\{[^}]*?\b(${KEY})\b(?!\s*:)[^}]*\}\s*(?::[^)]*)?\)\s*=>\s*${compareKey(String.raw`\1`)}`;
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

const skipSpace = (content, index) => {
  while (index < content.length && /\s/u.test(content[index])) index += 1;
  return index;
};

const skipNonNullAssertion = (content, index) => {
  const next = skipSpace(content, index);
  if (
    content[next] !== "!" ||
    content[next + 1] === "=" ||
    /[\n\r\u2028\u2029]/u.test(content.slice(index, next))
  )
    return next;
  return skipSpace(content, next + 1);
};

const indexesFirstResult = (content, open, pairs) => {
  let end = pairs.get(open);
  if (end === undefined) return false;
  end = skipNonNullAssertion(content, end);
  const mapCall = content.startsWith("?.map(", end)
    ? "?.map("
    : content.startsWith(".map(", end)
      ? ".map("
      : undefined;
  if (mapCall !== undefined) {
    end = pairs.get(end + mapCall.length - 1);
    if (end === undefined) return false;
    end = skipNonNullAssertion(content, end);
  }
  return /^(?:(?:\?\.)?\[\s*0\s*\]|(?:\?\.|\.)(?:at\(\s*0\s*\)|shift\(\s*\)))/u.test(
    content.slice(end),
  );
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
