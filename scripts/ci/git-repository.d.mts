import type { ChangePlanRepository } from "./change-plan.mjs";

export function gitRepository(cwd?: string): ChangePlanRepository & {
  readonly readChangedBlobs: (
    ids: readonly string[],
    staged: boolean,
  ) => ReadonlyMap<string, string>;
  readonly changedSources: (
    base: string,
    staged: boolean,
  ) => ReadonlyMap<
    string,
    { oldPath?: string; oldId?: string; newId?: string }
  >;
};
