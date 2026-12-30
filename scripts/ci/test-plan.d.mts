export const SELECTION_CAP: number;
export const MAX_SHARDS: number;
export const TEST_SUFFIX: ".test.ts";
export function isTest(path: string): boolean;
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
