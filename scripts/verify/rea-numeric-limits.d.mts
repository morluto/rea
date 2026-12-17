export function parseRuntimeSettingEnvironments(source: string): Set<string>;

export function parseNumericLimitRegistry(source: string): Array<{
  name: string;
  update_mode: "restart";
  policy: "restart-only";
  read: "startup" | "per-call" | "construction";
  reason: string;
  provenance?: {
    kind: "external-reader" | "generated-control";
    source: string;
    witness: string;
    generator?: string;
    generatorWitness?: string;
  };
}>;

export function discoverNumericLimitUses(
  files: readonly { readonly path: string; readonly source: string }[],
): Map<
  string,
  {
    readonly path: string;
    read: "module" | "construction" | "unknown";
    readonly sites: Array<{
      readonly path: string;
      readonly read: "module" | "construction" | "unknown";
      readonly offset: number;
      readonly evidence: "direct" | "candidate";
    }>;
  }
> & {
  readonly unresolved: readonly {
    readonly path: string;
    readonly offset: number;
    readonly line: number;
    readonly column: number;
    readonly reason: string;
  }[];
};

export type RequiredRuntimeLimitFailure = {
  readonly code:
    | "required_runtime_limit_missing"
    | "required_runtime_limit_not_analysis_setting";
  readonly name: string;
};

export function requiredRuntimeLimitFailure(
  name: string,
  presence: {
    readonly inSource: boolean;
    readonly inRuntime: boolean;
    readonly inRegistry: boolean;
  },
): RequiredRuntimeLimitFailure | undefined;

export type DocumentedNumericLimit = {
  readonly name: string;
  readonly section: string;
  readonly defaultCell: string;
  readonly floorCell: string;
  readonly maximumCell: string;
};

export type ExportedNumericLimit = {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly defaultValue: number | null;
  readonly minimum: number;
  readonly maximum: number;
};

export function parseDocumentedNumericLimits(
  markdown: string,
): DocumentedNumericLimit[];

export function documentedLimitCell(
  cell: string,
  names: Readonly<Record<string, number>>,
):
  | { readonly ok: true; readonly value: number | null }
  | { readonly ok: false; readonly reason: string };

export function compareDocumentedNumericLimits(
  rows: readonly DocumentedNumericLimit[],
  bounds: readonly ExportedNumericLimit[],
  names: Readonly<Record<string, number>>,
): string[];

export function loadExportedNumericLimitBounds(): Promise<{
  readonly bounds: readonly ExportedNumericLimit[];
  readonly names: Readonly<Record<string, number>>;
  readonly failures: readonly string[];
}>;
