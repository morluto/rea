import type { TestSelectionPlan } from "./test-plan.d.mts";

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
export function builtTestResourceRules(): string[];
export function testResourceRules(
  includesTest: (path: string) => boolean,
  inherited?: readonly string[],
): string[];
export function testCheckout(
  rules: readonly string[],
  files?: readonly string[],
): string;
export function isNixCheckInput(path: string): boolean;
export function isTestHelperModule(path: string): boolean;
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
