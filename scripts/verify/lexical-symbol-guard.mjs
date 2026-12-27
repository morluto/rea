import ts from "typescript6";

export const guardSourceFile = (path, source) =>
  ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

export const lexicalSymbols = (sourceFile) => {
  let checker;
  return (identifier) => {
    if (checker === undefined) {
      const options = { noLib: true, noResolve: true, types: [] };
      const host = ts.createCompilerHost(options);
      host.getSourceFile = (name) =>
        name === sourceFile.fileName ? sourceFile : undefined;
      checker = ts
        .createProgram([sourceFile.fileName], options, host)
        .getTypeChecker();
    }
    return checker.getSymbolAtLocation(identifier);
  };
};
