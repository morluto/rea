export declare const LAYER_ORDER: readonly string[];
export declare const UNIT_LAYERS: Readonly<Record<string, string>>;

export declare const LAYER_EXCEPTIONS: readonly {
  readonly file: string;
  readonly target: string;
  readonly reason: string;
}[];

export function isLayerException(file: string, target: string): boolean;

export function sourceUnit(path: string): string | undefined;

export function isProviderUnit(unit: string): boolean;

export declare const ENTRY_FILES: Readonly<Record<string, readonly string[]>>;

export declare const PROVIDER_DEPENDENCIES: readonly {
  readonly from: string;
  readonly to: string;
  readonly files: readonly string[];
  readonly reason: string;
}[];

export interface ProviderBoundaryFacts {
  readonly crossProvider: Readonly<Record<string, number>>;
  readonly entry: Readonly<Record<string, number>>;
}

export interface LayerGraphFacts extends ProviderBoundaryFacts {
  readonly undeclared: readonly string[];
  readonly upward: Readonly<Record<string, number>>;
  readonly cycles: readonly string[];
}

export type LayerBaseline = Pick<LayerGraphFacts, "upward" | "cycles"> &
  Partial<ProviderBoundaryFacts>;

export function layerGraphFacts(
  imports: readonly { readonly file: string; readonly target: string }[],
  files?: readonly string[],
): LayerGraphFacts;

export function compareLayerBaseline(
  facts: LayerGraphFacts,
  baseline: LayerBaseline,
): { readonly failures: string[]; readonly lowerable: string[] };

export function lowerLayerBaseline(
  facts: LayerGraphFacts,
  baseline: LayerBaseline,
): Required<LayerBaseline>;
