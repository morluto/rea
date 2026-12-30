export const mcpRequestHeaderEntries = (
  headers: Readonly<Record<string, string>>,
): [string, string][] =>
  Object.entries(headers).map(([name, value]) => [
    name === "__proto__" ? "__Proto__" : name,
    value,
  ]);
