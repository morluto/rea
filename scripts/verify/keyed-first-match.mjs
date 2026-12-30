import {
  afterTypeArguments,
  callOpenAfterTypeArguments,
  isMemberAccess,
  tokenize,
} from "./source-tokens.mjs";

const KEY_FIELDS = ["name", "type", "cmd", "command", "tag"];
const LOOKUP_NAMES = new Set(["find", "findLast", "filter"]);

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

const skipNonNullAssertions = (tokens, end) => {
  while (tokens[end]?.nonNullAssertion === true) end += 1;
  return end;
};

const keyOperandEnd = (tokens, start, binding, member) => {
  const identifier = tokens[start];
  if (identifier?.kind !== "id" || identifier.text !== binding)
    return undefined;
  if (!member) return skipNonNullAssertions(tokens, start + 1);
  const access = skipNonNullAssertions(tokens, start + 1);
  const field = tokens[access + 1];
  return isMemberAccess(tokens[access]) &&
    field?.kind === "id" &&
    KEY_FIELDS.includes(field.text)
    ? skipNonNullAssertions(tokens, access + 2)
    : undefined;
};

const comparesKey = (tokens, start, { binding, member }) => {
  const equality = firstEquality(tokens, start);
  if (equality === undefined || equality === start) return false;
  if (keyOperandEnd(tokens, start, binding, member) === equality) return true;
  const end = keyOperandEnd(tokens, equality + 1, binding, member);
  if (end === undefined) return false;
  const after = tokens[end];
  return (
    after === undefined ||
    (after.kind === "punct" && COMPARISON_END.has(after.text))
  );
};

const groupPairs = (tokens) => {
  const pairs = new Map();
  const open = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "punct") continue;
    if (GROUP_OPEN.has(token.text)) open.push(token.start);
    else if (GROUP_CLOSE.has(token.text)) {
      const start = open.pop();
      if (start !== undefined) pairs.set(start, index);
    }
  }
  return pairs;
};

const keyBinding = (tokens, start, groups) => {
  const token = tokens[start];
  if (token === undefined) return undefined;
  if (token.kind === "id")
    return { binding: token.text, member: true, end: start + 1 };
  const close = groups.get(token.start);
  if (close === undefined) return undefined;
  if (token.text === "[") {
    const field = tokens[start + 1];
    return close === start + 2 &&
      field?.kind === "id" &&
      KEY_FIELDS.includes(field.text)
      ? { binding: field.text, member: false, end: close + 1 }
      : undefined;
  }
  if (token.text !== "{") return undefined;
  for (let index = start + 1; index < close; index += 1) {
    const field = tokens[index];
    if (
      field.kind === "id" &&
      (index === start + 1 || tokens[index - 1].text === ",") &&
      KEY_FIELDS.includes(field.text) &&
      tokens[index + 1]?.text !== ":"
    )
      return { binding: field.text, member: false, end: close + 1 };
    index = groups.get(field.start) ?? index;
  }
  return undefined;
};

const arrowAfterType = (tokens, start, end, groups) => {
  for (let index = start; index < end; index += 1) {
    const token = tokens[index];
    if (token.kind !== "punct") continue;
    if (token.text === "=>") return index;
    if (token.text === "," || token.text === ";" || token.text === "=")
      return undefined;
    if (token.text === "<") index = afterTypeArguments(tokens, index) - 1;
    else index = groups.get(token.start) ?? index;
  }
  return undefined;
};

const lookupPredicate = (tokens, open, groups) => {
  const close = groups.get(tokens[open].start);
  if (close === undefined) return undefined;
  const first = open + 1;
  const start =
    tokens[first]?.text === "<" ? afterTypeArguments(tokens, first) : first;
  const parenthesized = tokens[start]?.text === "(";
  const paramEnd = parenthesized ? groups.get(tokens[start].start) : undefined;
  if ((parenthesized || start !== first) && paramEnd === undefined)
    return undefined;
  const key = keyBinding(tokens, parenthesized ? start + 1 : start, groups);
  if (key === undefined) return undefined;
  const trailingComma =
    key.end + 1 === paramEnd && tokens[key.end]?.text === ",";
  if (
    paramEnd !== undefined &&
    key.end !== paramEnd &&
    !trailingComma &&
    tokens[key.end]?.text !== ":"
  )
    return undefined;
  let arrow = paramEnd === undefined ? key.end : paramEnd + 1;
  if (paramEnd !== undefined && tokens[arrow]?.text === ":")
    arrow = arrowAfterType(tokens, arrow + 1, close, groups);
  return arrow !== undefined && tokens[arrow]?.text === "=>"
    ? { ...key, arrow }
    : undefined;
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

const comparisonStart = (content, tokens, arrow) => {
  const open = arrow + 1;
  if (tokens[open]?.text !== "{") return arrow + 1;
  const statement = tokens[open + 1];
  if (statement?.kind !== "id" || statement.text !== "return") return undefined;
  const expression = tokens[open + 2];
  if (expression === undefined) return undefined;
  return /[\n\r\u2028\u2029]/u.test(
    content.slice(statement.start + statement.text.length, expression.start),
  )
    ? undefined
    : open + 2;
};

const indexesFirstResult = (content, open, endOfGroup) => {
  let end = endOfGroup(open);
  if (end === undefined) return false;
  end = skipNonNullAssertion(content, end);
  const mapCall = content.startsWith("?.map(", end)
    ? "?.map("
    : content.startsWith(".map(", end)
      ? ".map("
      : undefined;
  if (mapCall !== undefined) {
    end = endOfGroup(end + mapCall.length - 1);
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
  const groups = groupPairs(tokens);
  const endOfGroup = (start) => {
    const close = tokens[groups.get(start)];
    return close === undefined ? undefined : close.start + close.text.length;
  };
  let total = 0;
  for (let index = 0; index + 2 < tokens.length; index += 1) {
    const name = tokens[index + 1];
    const open = tokens[index + 2];
    if (
      !isMemberAccess(tokens[index]) ||
      name.kind !== "id" ||
      !LOOKUP_NAMES.has(name.text) ||
      open.text !== "("
    )
      continue;
    const predicate = lookupPredicate(tokens, index + 2, groups);
    if (predicate === undefined) continue;
    const start = comparisonStart(content, tokens, predicate.arrow);
    if (start === undefined || !comparesKey(tokens, start, predicate)) continue;
    if (
      name.text !== "filter" ||
      indexesFirstResult(content, open.start, endOfGroup)
    )
      total += 1;
  }
  return total;
};
