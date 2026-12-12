/** Visit distinct secondary names in provider order without allocating for small lists. */
export const reduceProcedureAliases = <Value, Context>(
  primaryName: string,
  aliases: readonly string[],
  value: Value,
  context: Context,
  visit: (current: Value, alias: string, context: Context) => Value,
): Value => {
  if (aliases.length === 0) return value;
  if (aliases.length === 1) {
    const alias = aliases[0]!;
    return alias === primaryName ? value : visit(value, alias, context);
  }
  if (aliases.length <= 8) {
    for (let i = 0; i < aliases.length; i += 1) {
      const alias = aliases[i]!;
      if (alias !== primaryName && aliases.indexOf(alias) === i)
        value = visit(value, alias, context);
    }
    return value;
  }
  const seen = new Set<string>([primaryName]);
  for (let i = 0; i < aliases.length; i += 1) {
    const alias = aliases[i]!;
    if (seen.has(alias)) continue;
    seen.add(alias);
    value = visit(value, alias, context);
  }
  return value;
};
