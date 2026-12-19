import { stripTypeScriptTypes } from "node:module";
import {
  afterTypeArguments,
  callOpenAfterTypeArguments,
  tokenize,
} from "./source-tokens.mjs";
import { completeEvidenceClient } from "../lib/complete-evidence.mjs";

// Skips files that never name Client. Comments between `new`, `Client` and
// `(` are read from the tokens, so this test must not require them adjacent.
const MENTIONS_CLIENT = /\bClient\b/u;
const OPENERS = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);

const quotedText = (source, token) => {
  const quote = source[token.start];
  if (quote !== '"' && quote !== "'") return undefined;
  let text = "";
  for (let at = token.start + 1; at < source.length; at += 1) {
    if (source[at] === quote) return text;
    if (source[at] === "\\") at += 1;
    text += source[at];
  }
  return undefined;
};

const keyName = (source, token) =>
  token.kind === "id" ? token.text : quotedText(source, token);

const isPunct = (token, text) => token?.kind === "punct" && token.text === text;

const endsArgument = (token) => isPunct(token, ",") || isPunct(token, ")");

const optionsLiteralEndsArgument = (source, tokens, start) => {
  let depth = 0;
  let angles = 0;
  let end = start;
  for (; end < tokens.length; end += 1) {
    const token = tokens[end];
    if (token.kind !== "punct") continue;
    if (token.text === "," && depth === 0 && angles === 0) break;
    if (token.text === ")" && depth === 0) break;
    if (OPENERS.has(token.text)) depth += 1;
    else if (token.text === ")" || token.text === "}" || token.text === "]")
      depth -= 1;
    else if (token.text === "<") angles += 1;
    else if (token.text === ">" && angles > 0) angles -= 1;
  }
  if (end === start) return false;
  const text = source.slice(
    tokens[start].start,
    end < tokens.length ? tokens[end].start : source.length,
  );
  try {
    const stripped = stripTypeScriptTypes(`const __options = ${text};`);
    const { tokens: shape } = tokenize(
      stripped.slice(stripped.indexOf("=") + 1),
    );
    let open = 0;
    while (isPunct(shape[open], "(")) open += 1;
    if (!isPunct(shape[open], "{")) return false;
    let at = open + 1;
    for (let depth = 1; at < shape.length && depth > 0; at += 1) {
      if (shape[at]?.kind !== "punct") continue;
      if (shape[at].text === "{") depth += 1;
      else if (shape[at].text === "}") depth -= 1;
    }
    for (let wrapper = 0; wrapper < open; wrapper += 1, at += 1)
      if (!isPunct(shape[at], ")")) return false;
    return shape.length === at + 1 && isPunct(shape[at], ";");
  } catch {
    return false;
  }
};

const callNamesValidator = (source, tokens, open) => {
  const closers = [];
  let inOptions = false;
  let optionsStart = 0;
  let argumentObject = false;
  let objectDepth = 0;
  let named = false;
  for (let index = open; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (closers.length === 1 && isPunct(token, ",")) {
      if (inOptions) return false;
      inOptions = true;
      optionsStart = index + 1;
      continue;
    }
    if (token.kind === "punct" && OPENERS.has(token.text)) {
      if (
        inOptions &&
        token.text === "{" &&
        tokens
          .slice(optionsStart, index)
          .every((prefix) => isPunct(prefix, "("))
      ) {
        argumentObject = true;
        objectDepth = closers.length + 1;
        named = false;
      }
      closers.push(OPENERS.get(token.text));
      continue;
    }
    if (token.kind === "punct" && token.text === closers.at(-1)) {
      closers.pop();
      if (closers.length === 0) return false;
      if (
        token.text === "}" &&
        argumentObject &&
        closers.length === objectDepth - 1
      ) {
        if (
          named &&
          ((closers.length === 1 && endsArgument(tokens[index + 1])) ||
            optionsLiteralEndsArgument(source, tokens, optionsStart))
        )
          return true;
        argumentObject = false;
      }
      continue;
    }
    if (
      closers.length !== objectDepth ||
      closers.at(-1) !== "}" ||
      !argumentObject
    )
      continue;
    const before = tokens[index - 1];
    const after = tokens[index + 1];
    if (
      (isPunct(before, "{") || isPunct(before, ",")) &&
      (isPunct(after, ":") || isPunct(after, ",") || isPunct(after, "}")) &&
      keyName(source, token) === "jsonSchemaValidator"
    )
      named = true;
  }
  return false;
};

const clientCallOpen = (tokens, start) => {
  let identifier = start;
  while (isPunct(tokens[identifier], "(")) identifier += 1;
  if (tokens[identifier]?.kind !== "id" || tokens[identifier].text !== "Client")
    return undefined;
  let at = identifier + 1;
  for (let opening = start; opening < identifier; opening += 1) {
    at = afterTypeArguments(tokens, at);
    if (!isPunct(tokens[at], ")")) return undefined;
    at += 1;
  }
  return callOpenAfterTypeArguments(tokens, at);
};

export const countDefaultValidationClients = (content) => {
  if (!MENTIONS_CLIENT.test(content)) return 0;
  const { tokens } = tokenize(content);
  let count = 0;
  for (let index = 0; index + 2 < tokens.length; index += 1) {
    if (tokens[index].kind !== "id" || tokens[index].text !== "new") continue;
    const open = clientCallOpen(tokens, index + 1);
    if (open !== undefined && !callNamesValidator(content, tokens, open))
      count += 1;
  }
  return count;
};
