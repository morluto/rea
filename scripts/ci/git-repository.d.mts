import type { ChangePlanRepository } from "./change-plan.mjs";

export function gitRepository(
  cwd?: string,
  options?: { readonly prefetch?: boolean },
): Required<ChangePlanRepository> & {
  readonly listRegularFilesAtHead: (
    paths: readonly string[],
    include?: (path: string) => boolean,
  ) => readonly string[] | undefined;
  readonly regularFilesAtHead: (paths: readonly string[]) => boolean;
  readonly gitPath: (path: string) => string;
  readonly readChangedBlobs: (
    base: string,
    staged: boolean,
    pathsById: ReadonlyMap<string, string>,
  ) => ReadonlyMap<string, string>;
  readonly changedSources: (
    base: string,
    staged: boolean,
  ) => ReadonlyMap<
    string,
    { oldPath?: string; oldId?: string; newId?: string }
  >;
};
