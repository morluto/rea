import {
  afterTypeArguments,
  isMemberAccess,
  tokenize,
} from "./source-tokens.mjs";

const matches = (tokens, start, pattern) =>
  pattern.every((text, offset) => tokens[start + offset]?.text === text);

const objectLiterals = ['"object"', "'object'"];

const recordTestEnd = (source, tokens, start) => {
  const first = tokens[start + 1];
  if (first?.kind !== "id") return undefined;
  const operand = [first.text];
  let end = start + 2;
  while (tokens[end]?.text === "." && tokens[end + 1]?.kind === "id") {
    operand.push(".", tokens[end + 1].text);
    end += 2;
  }
  const comparison = tokens[end + 1];
  if (
    tokens[end]?.text !== "===" ||
    comparison?.kind !== "string" ||
    !objectLiterals.some((literal) =>
      source.startsWith(literal, comparison.start),
    )
  )
    return undefined;
  const tail = [
    "&&",
    ...operand,
    "!==",
    "null",
    "&&",
    "!",
    "Array",
    ".",
    "isArray",
    "(",
    ...operand,
    ")",
  ];
  return matches(tokens, end + 2, tail) ? end + 2 + tail.length : undefined;
};

const afterParameters = (tokens, open) => {
  let depth = 1;
  let index = open + 1;
  for (; index < tokens.length && depth > 0; index += 1) {
    if (tokens[index].text === "(") depth += 1;
    if (tokens[index].text === ")") depth -= 1;
  }
  return index;
};

const afterReturnType = (tokens, start) => {
  if (tokens[start]?.text !== ":") return start;
  let index = start + 1;
  for (; index < tokens.length; index += 1) {
    const text = tokens[index].text;
    if (text === "<") index = afterTypeArguments(tokens, index) - 1;
    else if (["=>", "{", ";", "="].includes(text)) break;
  }
  return index;
};

const assignmentIndex = (tokens, start) => {
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    const text = tokens[index].text;
    if (text === "(" || text === "[" || text === "{") depth += 1;
    else if (text === ")" || text === "]" || text === "}") depth -= 1;
    else if (depth === 0 && text === "<")
      index = afterTypeArguments(tokens, index) - 1;
    else if (depth === 0 && text === "=") return index;
    else if (depth === 0 && [",", ";"].includes(text)) return undefined;
  }
  return undefined;
};

const helperTest = (source, tokens, index) => {
  const arrow = tokens[index].text === "const";
  let open;
  if (arrow) {
    let assignment = index + 2;
    if (tokens[assignment]?.text === ":") {
      assignment = assignmentIndex(tokens, assignment + 1);
    }
    if (assignment === undefined || tokens[assignment]?.text !== "=")
      return undefined;
    open = afterTypeArguments(tokens, assignment + 1);
  } else if (tokens[index + 1]?.kind === "id") {
    open = afterTypeArguments(tokens, index + 2);
  } else {
    open = afterTypeArguments(tokens, index + 1);
  }
  const parenthesized = tokens[open]?.text === "(";
  if (!arrow && !parenthesized) return undefined;
  const binding = tokens[open + (parenthesized ? 1 : 0)];
  if (binding?.kind !== "id") return undefined;
  let body = parenthesized
    ? afterReturnType(tokens, afterParameters(tokens, open))
    : open + 1;
  if (arrow) {
    if (tokens[body]?.text !== "=>") return undefined;
    body += 1;
  }
  const block = tokens[body]?.text === "{";
  if (!arrow && !block) return undefined;
  const test = body + (block ? 2 : 0);
  if (block && tokens[body + 1]?.text !== "return") return undefined;
  if (!matches(tokens, test, ["typeof", binding.text, "==="])) return undefined;
  if (
    block &&
    /[\n\r\u2028\u2029]/u.test(
      source.slice(
        tokens[body + 1].start + "return".length,
        tokens[test].start,
      ),
    )
  )
    return undefined;
  return { test, requiresClosingBrace: arrow && block };
};

const mayContainRecordPredicate = (source) =>
  source.includes("isRecord") ||
  (source.includes("isArray") &&
    source.includes("typeof") &&
    objectLiterals.some((literal) => source.includes(literal)));

export const recordPredicateCounts = (source) => {
  let named = 0;
  let bodies = 0;
  let inline = 0;
  if (!mayContainRecordPredicate(source)) return { named, bodies, inline };

  const { tokens } = tokenize(source);
  const helpers = new Map();
  for (const [index, token] of tokens.entries()) {
    const binding = tokens[index + 1]?.kind === "id";
    if (
      (token.text === "const" && binding) ||
      (token.text === "function" &&
        !isMemberAccess(tokens[index - 1]) &&
        (binding || ["(", "<"].includes(tokens[index + 1]?.text)))
    ) {
      if (tokens[index + 1]?.text === "isRecord") named += 1;
      const helper = helperTest(source, tokens, index);
      if (helper !== undefined) helpers.set(helper.test, helper);
    }
    if (token.text !== "typeof" || token.keyword !== true) continue;
    const end = recordTestEnd(source, tokens, index);
    if (end === undefined) continue;
    const helper = helpers.get(index);
    const terminator = tokens[end]?.text;
    if (
      helper !== undefined &&
      (terminator === "}" ||
        (terminator === ";" &&
          (!helper.requiresClosingBrace || tokens[end + 1]?.text === "}")))
    )
      bodies += 1;
    else inline += 1;
  }
  return { named, bodies, inline };
};
