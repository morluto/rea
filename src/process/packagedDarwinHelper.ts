import { accessSync, constants, statSync } from "node:fs";

export class PackagedDarwinHelperError extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
    readonly remediation = "Reinstall REA for this host.",
  ) {
    super(`Cannot use the packaged macOS helper at ${path}. ${remediation}`, {
      cause,
    });
  }
}

export const findPackagedDarwinHelper = (path: string): string | undefined => {
  try {
    const file = statSync(path, { throwIfNoEntry: false });
    if (file === undefined) return undefined;
    if (!file.isFile()) throw new Error("Expected a regular executable file");
    accessSync(path, constants.X_OK);
    return path;
  } catch (cause: unknown) {
    throw new PackagedDarwinHelperError(path, cause);
  }
};
