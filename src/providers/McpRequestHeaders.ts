/**
 * Node Fetch copies wire headers into a plain object by assignment, losing
 * the exact spelling "__proto__". HTTP field names are case-insensitive.
 * Keep every entry in order, including names differing only by case.
 */
export const mcpRequestHeaderEntries = (
  headers: Readonly<Record<string, string>>,
): [string, string][] =>
  Object.entries(headers).map(([name, value]) => [
    name === "__proto__" ? "__Proto__" : name,
    value,
  ]);
