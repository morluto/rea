export function prepareWindowsNativeInspectionWorkspace(input: {
  readonly root: string;
  readonly artifact: string;
  readonly workspace: string;
}): Promise<string>;
