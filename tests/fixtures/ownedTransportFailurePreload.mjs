import { registerHooks } from "node:module";

const failure = `export const createOwnedMcpStdioTransport = async () => {
  throw new Error("could not create the MCP transport");
};`;

registerHooks({
  resolve(specifier, context, next) {
    return specifier.endsWith("/owned-mcp-stdio.mjs")
      ? {
          shortCircuit: true,
          url: "data:text/javascript," + encodeURIComponent(failure),
        }
      : next(specifier, context);
  },
});
