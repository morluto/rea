import type { ChangePlanRepository } from "./change-plan.mjs";

export function gitRepository(
  cwd?: string,
  options?: { readonly prefetch?: boolean },
): ChangePlanRepository & {
  readonly regularFilesAtHead: (paths: readonly string[]) => boolean;
  readonly gitPath: (path: string) => string;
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
