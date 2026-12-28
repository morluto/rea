import type { RuleTester } from "oxlint/plugins-dev";

declare const rule: Parameters<RuleTester["run"]>[1];
export declare const createRule: (
  baseline: Readonly<Record<string, number>>,
) => typeof rule;
export default rule;
