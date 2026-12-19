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

/** @param {string} content */
export const toolRegistrationCount = (content) => {
  if (!content.includes("registerTool")) return 0;
  const { tokens } = tokenize(content);
  let count = 0;
  for (let at = 0; at + 2 < tokens.length; at += 1) {
    if (!isMemberAccess(tokens[at])) continue;
    const name = tokens[at + 1];
    if (name?.kind !== "id" || name.text !== "registerTool") continue;
    if (callOpenAfterTypeArguments(tokens, at + 2) !== undefined) count += 1;
  }
  return count;
};
