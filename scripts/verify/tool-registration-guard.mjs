import {
  afterTypeArguments,
  opensCallArguments,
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
    "src/server/environment/environmentMcpServer.ts",
    "The agent environment server serves its own catalog, not REA's.",
  ],
]);

/**
 * @param {readonly import("./source-tokens.d.mts").SourceToken[]} tokens
 * @param {number} close
 */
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

/**
 * @param {readonly import("./source-tokens.d.mts").SourceToken[]} tokens
 * @param {number} afterName
 */
const opensRegistrationCall = (tokens, afterName) => {
  let at = afterTypeArguments(tokens, afterName);
  for (;;) {
    const token = tokens[at];
    if (token?.kind !== "punct") return false;
    if (token.text === "(") return true;
    if (token.text !== ")") return false;
    const open = matchingOpenParen(tokens, at);
    if (open === undefined || opensCallArguments(tokens, open)) return false;
    at = afterTypeArguments(tokens, at + 1);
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
