import type { ClientConfigurationPublication } from "./ClientConfigurationPublication.js";

export interface ManagedPathStats {
  readonly uid?: number;
  isFile?(): boolean;
  isDirectory?(): boolean;
  isSymbolicLink(): boolean;
}

export interface UninstallFileSystem {
  readText(path: string): Promise<string>;
  readRegularText?(path: string): Promise<string>;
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
  stat(path: string): Promise<ManagedPathStats>;
  realpath?(path: string): Promise<string>;
  remove(path: string, recursive?: boolean): Promise<void>;
  removeEmptyDirectory?(path: string): Promise<void>;
}

export interface UninstallAction {
  readonly status: "removed" | "retained" | "skipped" | "failed";
  readonly detail: string;
  readonly configuration_path?: string;
}

export interface UninstallItem extends UninstallAction {
  readonly name: string;
  readonly actions?: readonly UninstallAction[];
}

export const item = (
  name: string,
  status: UninstallItem["status"],
  detail: string,
): UninstallItem => ({ name, status, detail });

export const uninstallItemActions = ({
  name: _name,
  actions,
  ...action
}: UninstallItem): readonly UninstallAction[] =>
  actions !== undefined && actions.length > 0 ? actions : [action];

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
