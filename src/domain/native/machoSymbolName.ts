export const machoRuntimeSymbolName = (
  symbolTableName: string | null,
): string | null => {
  if (symbolTableName === null) return null;
  const runtimeName = symbolTableName.startsWith("_")
    ? symbolTableName.slice(1)
    : symbolTableName;
  return runtimeName.length === 0 ? null : runtimeName;
};
