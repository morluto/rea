import { callOpenAfterTypeArguments, tokenize } from "./source-tokens.mjs";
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

// Type assertions keep the object as the options argument, as in
// `new Client(info, { jsonSchemaValidator } as ClientOptions)`.
const wrappedOptionsFollow = (tokens, index) => {
  const next = tokens[index + 1];
  return (
    isPunct(next, ",") ||
    isPunct(next, ")") ||
    (next?.kind === "id" && (next.text === "as" || next.text === "satisfies"))
  );
};

const callNamesValidator = (source, tokens, open) => {
  const closers = [];
  let inOptions = false;
  let argumentObject = false;
  let named = false;
  for (let index = open; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (closers.length === 1 && isPunct(token, ",")) {
      if (inOptions) return false;
      inOptions = true;
      continue;
    }
    if (token.kind === "punct" && OPENERS.has(token.text)) {
      if (closers.length === 1 && token.text === "{") {
        const before = tokens[index - 1];
        argumentObject = inOptions && isPunct(before, ",");
        named = false;
      }
      closers.push(OPENERS.get(token.text));
      continue;
    }
    if (token.kind === "punct" && token.text === closers.at(-1)) {
      closers.pop();
      if (closers.length === 0) return false;
      if (
        closers.length === 1 &&
        token.text === "}" &&
        argumentObject &&
        named &&
        wrappedOptionsFollow(tokens, index)
      )
        return true;
      continue;
    }
    if (closers.length !== 2 || closers[1] !== "}" || !argumentObject) continue;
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

export const countDefaultValidationClients = (content) => {
  if (!MENTIONS_CLIENT.test(content)) return 0;
  const { tokens } = tokenize(content);
  let count = 0;
  for (let index = 0; index + 2 < tokens.length; index += 1) {
    if (
      tokens[index].kind !== "id" ||
      tokens[index].text !== "new" ||
      tokens[index + 1].kind !== "id" ||
      tokens[index + 1].text !== "Client"
    )
      continue;
    const open = callOpenAfterTypeArguments(tokens, index + 2);
    if (open !== undefined && !callNamesValidator(content, tokens, open))
      count += 1;
  }
  return count;
};
