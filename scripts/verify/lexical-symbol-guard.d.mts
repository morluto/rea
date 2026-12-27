import type ts from "typescript6";

export declare const guardSourceFile: (
  path: string,
  source: string,
) => ts.SourceFile;
export declare const lexicalSymbols: (
  file: ts.SourceFile,
) => (identifier: ts.Identifier) => ts.Symbol | undefined;
