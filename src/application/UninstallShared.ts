import type { ClientConfigurationPublication } from "./ClientConfigurationPublication.js";

export interface ManagedPathStats {
  readonly uid?: number;
  isFile?(): boolean;
  isDirectory?(): boolean;
  isSymbolicLink(): boolean;
}

interface UninstallReader {
  readText(path: string): Promise<string>;
  readRegularText?(path: string): Promise<string>;
  stat(path: string): Promise<ManagedPathStats>;
  realpath?(path: string): Promise<string>;
}

/** Injectable filesystem operations used to prove uninstall failure recovery. */
export interface UninstallFileSystem extends UninstallReader {
  readonly dryRun?: false;
  /** Preserve the first backup; reject an existing destination with EEXIST. */
  copy(source: string, destination: string): Promise<void>;
  publishConfiguration(
    path: string,
    contents: string,
    original: string,
  ): Promise<
    Pick<
      ClientConfigurationPublication,
      "path" | "verify" | "assertCurrent" | "restore"
    >
  >;
  remove(path: string, recursive?: boolean): Promise<void>;
  /** Remove a directory only if it is empty; a non-empty one is kept. */
  removeEmptyDirectory?(path: string): Promise<void>;
}

/** Preview can inspect the same files but has no backup, write or removal methods. */
export type UninstallAccess =
  | UninstallFileSystem
  | (UninstallReader & { readonly dryRun: true });

export const previewAccess = (files: UninstallFileSystem): UninstallAccess => ({
  dryRun: true,
  readText: (path) => files.readText(path),
  stat: (path) => files.stat(path),
  ...(files.realpath === undefined
    ? {}
    : { realpath: files.realpath.bind(files) }),
  ...(files.readRegularText === undefined
    ? {}
    : { readRegularText: files.readRegularText.bind(files) }),
});

/** One planned, completed or refused action with its selected path. */
export interface UninstallAction {
  readonly status:
    | "would_remove"
    | "removed"
    | "retained"
    | "skipped"
    | "failed";
  readonly detail: string;
  readonly configuration_path?: string;
  readonly path?: string;
}

/** One client summary with its constituent actions when multiple paths apply. */
export interface UninstallItem extends UninstallAction {
  readonly name: string;
  readonly actions?: readonly UninstallAction[];
}

export const item = (
  name: string,
  status: UninstallItem["status"],
  detail: string,
): UninstallItem => ({ name, status, detail });

/** Summarize peer destinations by their highest-priority outcome. */
export const aggregateUninstallStatus = (
  actions: readonly Pick<UninstallAction, "status">[],
): UninstallAction["status"] =>
  actions.reduce<UninstallAction["status"]>(
    (selected, action) =>
      uninstallStatusPriority(action.status) > uninstallStatusPriority(selected)
        ? action.status
        : selected,
    "skipped",
  );

const uninstallStatusPriority = (status: UninstallItem["status"]): number => {
  switch (status) {
    case "failed":
      return 3;
    case "removed":
    case "would_remove":
      return 2;
    case "retained":
      return 1;
    case "skipped":
      return 0;
    default: {
      const exhaustive: never = status;
      throw new TypeError(
        `Unhandled uninstall item status: ${String(exhaustive)}`,
      );
    }
  }
};
