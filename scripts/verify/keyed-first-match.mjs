import {
  callOpenAfterTypeArguments,
  isMemberAccess,
  tokenize,
} from "./source-tokens.mjs";

const KEY_FIELDS = ["name", "type", "cmd", "command", "tag"];
const KEY = `(?:${KEY_FIELDS.join("|")})`;
const RETURN_TYPE = String.raw`(?:\s*:\s*[^=]+?)?`;
const PLAIN = String.raw`\(?\s*(\w+)\s*(?::[^)=]*)?\)?\s*${RETURN_TYPE}=>`;
const DESTRUCTURED = String.raw`\(\s*\{[^}]*?\b(${KEY})\b(?!\s*:)[^}]*\}\s*(?::[^)]*)?\)\s*${RETURN_TYPE}=>`;
const FIND = String.raw`\.find(?:Last)?\(\s*`;
const FILTER = String.raw`\.filter\(\s*`;

const PATTERNS = [
  { predicate: PLAIN, member: true },
  { predicate: DESTRUCTURED, member: false },
].map(({ predicate, member }) => ({
  find: new RegExp(FIND + predicate, "gu"),
  filter: new RegExp(FILTER + predicate, "gu"),
  member,
}));

const GROUP_OPEN = new Set(["(", "[", "{"]);
const GROUP_CLOSE = new Set([")", "]", "}"]);
const COMPARISON_END = new Set([
  ...GROUP_CLOSE,
  ",",
  ";",
  "&&",
  "||",
  "??",
  "?",
  ":",
  "&",
  "|",
  "^",
  "=",
  "=>",
  "==",
  "!=",
  "!==",
  "===",
]);

const firstEquality = (tokens, start) => {
  let depth = 0;
  for (let at = start; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token.kind === "substitution-end") depth -= 1;
    if (token.opensSubstitution) depth += 1;
    if (token.kind !== "punct") continue;
    if (depth === 0 && COMPARISON_END.has(token.text))
      return token.text === "===" ? at : undefined;
    if (depth === 0 && token.text === "<") {
      const call = callOpenAfterTypeArguments(tokens, at);
      if (call !== undefined) at = call - 1;
    }
    if (GROUP_OPEN.has(token.text)) depth += 1;
    else if (GROUP_CLOSE.has(token.text)) depth -= 1;
  }
  return undefined;
};

const keyOperandEnd = (tokens, start, binding, member) => {
  const identifier = tokens[start];
  if (identifier?.kind !== "id" || identifier.text !== binding)
    return undefined;
  if (!member) return start + 1;
  const field = tokens[start + 2];
  return isMemberAccess(tokens[start + 1]) &&
    field?.kind === "id" &&
    KEY_FIELDS.includes(field.text)
    ? start + 3
    : undefined;
};

const comparesKey = (tokens, positions, match, member) => {
  const arrow = positions.get(match.index + match[0].length - 2);
  if (arrow === undefined || tokens[arrow].text !== "=>") return false;
  const start = arrow + 1;
  const equality = firstEquality(tokens, start);
  if (equality === undefined || equality === start) return false;
  const binding = match[1];
  if (keyOperandEnd(tokens, start, binding, member) === equality) return true;
  const end = keyOperandEnd(tokens, equality + 1, binding, member);
  if (end === undefined) return false;
  const after = tokens[end];
  return (
    after === undefined ||
    (after.kind === "punct" && COMPARISON_END.has(after.text))
  );
};

const parenthesisPairs = (tokens) => {
  const pairs = new Map();
  const open = [];
  for (const token of tokens) {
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
  if (!/\.(?:find(?:Last)?|filter)\(/u.test(content)) return 0;
  const { tokens } = tokenize(content);
  const positions = new Map(tokens.map(({ start }, index) => [start, index]));
  let total = 0;
  let pairs;
  for (const { find, filter, member } of PATTERNS) {
    for (const match of content.matchAll(find))
      if (comparesKey(tokens, positions, match, member)) total += 1;
    for (const match of content.matchAll(filter)) {
      if (!comparesKey(tokens, positions, match, member)) continue;
      pairs ??= parenthesisPairs(tokens);
      if (indexesFirstResult(content, match.index + ".filter".length, pairs))
        total += 1;
    }
  }
  return total;
};
