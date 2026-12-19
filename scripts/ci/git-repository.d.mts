import type { ChangePlanRepository } from "./change-plan.mjs";

export function gitRepository(cwd?: string): ChangePlanRepository & {
  readonly readIndex: (paths: readonly string[]) => ReadonlyMap<string, string>;
  readonly changedSources: (
    base: string,
    staged: boolean,
  ) => ReadonlyMap<string, string | undefined>;
};
