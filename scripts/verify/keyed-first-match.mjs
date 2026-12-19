import ts from "typescript6";

import {
  callOpenAfterTypeArguments,
  isMemberAccess,
  tokenize,
} from "./source-tokens.mjs";

const KEY_FIELDS = ["name", "type", "cmd", "command", "tag"];
const LOOKUP_NAMES = new Set(["find", "findLast", "filter"]);

const predicateBinding = (binding) => {
  if (ts.isIdentifier(binding)) return { binding: binding.text, member: true };
  if (!ts.isObjectBindingPattern(binding)) return undefined;
  const key = binding.elements.find(
    (element) =>
      element.propertyName === undefined &&
      ts.isIdentifier(element.name) &&
      KEY_FIELDS.includes(element.name.text),
  );
  return key === undefined
    ? undefined
    : { binding: key.name.text, member: false };
};

const lookupPredicate = (node, content) => {
  if (
    !ts.isCallExpression(node) ||
    !ts.isPropertyAccessExpression(node.expression)
  )
    return undefined;
  const name = node.expression.name;
  if (!LOOKUP_NAMES.has(name.text) || content[name.end] !== "(")
    return undefined;
  const predicate = node.arguments[0];
  if (
    predicate === undefined ||
    !ts.isArrowFunction(predicate) ||
    predicate.parameters.length !== 1
  )
    return undefined;
  const binding = predicateBinding(predicate.parameters[0].name);
  if (binding === undefined) return undefined;
  return { ...binding, predicate, name: name.text, open: name.end };
};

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

const comparesKey = (tokens, arrow, { binding, member }) => {
  if (arrow === undefined || tokens[arrow].text !== "=>") return false;
  const start = arrow + 1;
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
  const source = ts.createSourceFile(
    "lookup.ts",
    content,
    ts.ScriptTarget.Latest,
  );
  const visit = (node) => {
    const lookup = lookupPredicate(node, content);
    if (lookup !== undefined) {
      const arrow = positions.get(
        lookup.predicate.equalsGreaterThanToken.getStart(source),
      );
      if (comparesKey(tokens, arrow, lookup)) {
        if (lookup.name === "filter") {
          pairs ??= parenthesisPairs(tokens);
          if (indexesFirstResult(content, lookup.open, pairs)) total += 1;
        } else total += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return total;
};
