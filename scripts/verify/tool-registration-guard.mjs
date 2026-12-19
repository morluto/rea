import {
  callOpenAfterTypeArguments,
  isMemberAccess,
  tokenize,
} from "./source-tokens.mjs";

/**
 * Files that own registration rather than bypass it. Each entry gives the
 * reason.
 * @type {ReadonlyMap<string, string>}
 */
export const TOOL_REGISTRATION_OWNERS = new Map([
  ["src/server/contractToolBindings.ts", "The shared binding loop."],
  [
    "src/server/EvidenceMcpServerCore.ts",
    "Wraps the SDK registration every bound tool goes through.",
  ],
  [
    "src/server/RequestTrackingMcpServer.ts",
    "Forwards SDK registration to track in-flight requests.",
  ],
  [
    "src/server/environment/serveEnvironment.ts",
    "The agent environment server serves its own catalog, not REA's.",
  ],
]);

const endsExpression = (token) =>
  (token?.kind === "id" && token.keyword !== true) ||
  token?.kind === "number" ||
  token?.kind === "string" ||
  token?.kind === "regex" ||
  token?.kind === "substitution-end" ||
  token?.nonNullAssertion === true ||
  (token?.kind === "punct" && /^(?:[)\]}]|\+\+|--)$/u.test(token.text));

const matchingOpenParen = (tokens, close) => {
  let depth = 0;
  for (let at = close; at >= 0; at -= 1) {
    const token = tokens[at];
    if (token?.kind !== "punct") continue;
    if (token.text === ")") depth += 1;
    else if (token.text === "(") {
      depth -= 1;
      if (depth === 0) return at;
    }
  }
  return undefined;
};

const opensRegistrationCall = (tokens, afterName) => {
  let at = afterName;
  for (;;) {
    if (callOpenAfterTypeArguments(tokens, at) !== undefined) return true;
    const token = tokens[at];
    if (token?.kind !== "punct" || token.text !== ")") return false;
    const open = matchingOpenParen(tokens, at);
    if (open === undefined || endsExpression(tokens[open - 1])) return false;
    at += 1;
  }
};

/** @param {string} content */
export const toolRegistrationCount = (content) => {
  if (!content.includes("registerTool")) return 0;
  const { tokens } = tokenize(content);
  let count = 0;
  for (let at = 0; at + 2 < tokens.length; at += 1) {
    if (!isMemberAccess(tokens[at])) continue;
    const name = tokens[at + 1];
    if (name?.kind !== "id" || name.text !== "registerTool") continue;
    if (opensRegistrationCall(tokens, at + 2)) count += 1;
  }
  return count;
};
