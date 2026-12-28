export function providerCoverageTests(
  selected?: readonly string[],
): Promise<string[]>;
export function additionalCheckoutTests(
  files: readonly string[],
  listTests: () => readonly string[],
): Promise<string[]>;
export function workflowCheckoutTests(
  files: readonly string[],
  listTests: () => readonly string[],
): string[];
export function isCheckoutTest(path: string): boolean;
export function builtPublicationCheckoutRules(): string[];
export function publicationCheckoutRules(
  includesTest: (path: string) => boolean,
  inherited?: readonly string[],
): string[];
export function testCheckout(
  rules: readonly string[],
  files?: readonly string[],
): string;
export const SELECTION_CAP: number;
export function isNixCheckInput(path: string): boolean;
export function isTestHelperModule(path: string): boolean;
export type TestSelectionPlan =
  | {
      readonly version: 3;
      readonly mode: "full";
      readonly shadowFiles?: readonly string[];
      readonly reason: string;
    }
  | {
      readonly version: 3;
      readonly mode: "selected";
      readonly reason: string;
      readonly files: readonly string[];
      readonly shards: number;
    };
export type TestSelectionSnapshot = {
  readonly list: () => readonly string[];
  readonly read: (paths: readonly string[]) => ReadonlyMap<string, string>;
};
export type TestSelectionReason =
  | "changed"
  | "imports"
  | "built"
  | "beside"
  | "owner"
  | "names";
export function traceAffectedTests(request: {
  readonly files: readonly string[];
  readonly snapshot: TestSelectionSnapshot;
}): {
  readonly selected: ReadonlyMap<string, TestSelectionReason>;
  readonly untraced: readonly string[];
};
export function planTestSelection(request: {
  readonly files: readonly string[];
  readonly event: string;
  readonly tier: string;
  readonly code: boolean;
  readonly packageChecks: boolean;
  readonly workflowStepsOnly?: boolean;
  readonly snapshot: TestSelectionSnapshot;
}): TestSelectionPlan;
export function parseTestSelection(value: unknown): TestSelectionPlan;
export function testShards(tier: string, plan: TestSelectionPlan): string[];
export function linuxX64TestShards(
  tier: string,
  plan: TestSelectionPlan,
): string[];
export function planFastBuiltShard(
  shard: string,
):
  | { readonly architecture: "x64" }
  | { readonly architecture: "arm64"; readonly shard: string };
