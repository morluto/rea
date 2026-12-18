import { tokenize } from "./source-tokens.mjs";

/**
 * @param {import("./source-tokens.d.mts").SourceToken | undefined} token
 * @param {string} text
 */
const isPunct = (token, text) => token?.kind === "punct" && token.text === text;

/**
 * @param {readonly import("./source-tokens.d.mts").SourceToken[]} tokens
 * @param {number} start
 * @returns {number | undefined}
 */
const afterTypeArguments = (tokens, start) => {
  let depth = 0;
  for (let at = start; at < tokens.length; at += 1) {
    if (isPunct(tokens[at], "<")) depth += 1;
    else if (isPunct(tokens[at], ">")) {
      depth -= 1;
      if (depth === 0) return at + 1;
    }
  }
  return undefined;
};

/** @param {import("./source-tokens.d.mts").SourceToken | undefined} token */
const isRegistrationAccess = (token) =>
  isPunct(token, ".") || isPunct(token, "?.");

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

/** @param {string} content */
export const toolRegistrationCount = (content) => {
  const { tokens } = tokenize(content);
  let count = 0;
  for (let at = 0; at + 2 < tokens.length; at += 1) {
    if (!isRegistrationAccess(tokens[at])) continue;
    const name = tokens[at + 1];
    if (name?.kind !== "id" || name.text !== "registerTool") continue;
    const open = isPunct(tokens[at + 2], "<")
      ? afterTypeArguments(tokens, at + 2)
      : at + 2;
    if (open !== undefined && isPunct(tokens[open], "(")) count += 1;
  }
  return count;
};
