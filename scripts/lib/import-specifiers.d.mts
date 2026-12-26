export interface ImportSpecifierFact {
  readonly specifier: string;
  readonly line: number;
  readonly typeOnly: boolean;
}

export function importSpecifier(node: {
  readonly type: string;
}): string | undefined;

export function readImportSpecifiers(
  source: string,
): readonly ImportSpecifierFact[];

export interface VerifierSourceSpecifierFact {
  readonly specifier: string;
  readonly line: number;
}

export function readImportClosureSpecifiers(source: string): {
  readonly imports: readonly ImportSpecifierFact[];
  readonly verifierSources: readonly VerifierSourceSpecifierFact[];
};
