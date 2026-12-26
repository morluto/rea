export interface ModuleBoundaryViolation {
  readonly file: string;
  readonly line: number;
  readonly specifier: string;
  readonly target: string;
  readonly boundary:
    | "artifact-acquisition"
    | "process-capture"
    | "pure-layer"
    | "application-composition"
    | "provider-construction"
    | "provider-generated-catalog";
}

export function inspectModuleBoundaries(
  file: string,
  source: string,
  root: string,
): readonly ModuleBoundaryViolation[];

export interface ResolvedModuleImport {
  readonly file: string;
  readonly line: number;
  readonly specifier: string;
  readonly typeOnly: boolean;
  readonly target: string;
}

export function resolveModuleImports(
  file: string,
  source: string,
  root: string,
): readonly ResolvedModuleImport[];

export function inspectResolvedModuleBoundaries(
  imports: readonly ResolvedModuleImport[],
): readonly ModuleBoundaryViolation[];

export function packageImportTarget(root: string, specifier: string): string;
