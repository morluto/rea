export const MASTRACODE_DISABLE_MCP = "MASTRACODE_DISABLE_MCP";

// Mastra Code reads the switch with the same truthy set for its other
// MASTRACODE_DISABLE_* variables, so "0" and "false" leave MCP enabled.
const truthy = new Set(["1", "true", "yes", "on"]);

export const mastracodeMcpDisabled = (
  environment: Readonly<NodeJS.ProcessEnv>,
): boolean => {
  const value = environment[MASTRACODE_DISABLE_MCP]?.trim().toLowerCase();
  return value !== undefined && truthy.has(value);
};

/** Why Mastra Code will start no MCP server despite the saved registration. */
export const mastracodeMcpDisabledPolicy = (
  environment: Readonly<NodeJS.ProcessEnv>,
): string | undefined =>
  mastracodeMcpDisabled(environment)
    ? `${MASTRACODE_DISABLE_MCP} turns off every MCP source in Mastra Code, so this registration is not loaded in an environment that sets it. Unset ${MASTRACODE_DISABLE_MCP} or set it to 0, then restart Mastra Code.`
    : undefined;
