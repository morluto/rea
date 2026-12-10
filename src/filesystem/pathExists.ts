import { access } from "node:fs/promises";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";

/** Check whether a path resolves, propagating access failures other than ENOENT. */
export const pathExists = async (path: string): Promise<boolean> => {
  try {
    await access(path);
    return true;
  } catch (cause: unknown) {
    if (reportedSystemCode(cause) === "ENOENT") return false;
    throw cause;
  }
};
