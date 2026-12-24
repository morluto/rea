import { access } from "node:fs/promises";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";

export const pathExists = async (path: string): Promise<boolean> => {
  try {
    await access(path);
    return true;
  } catch (cause: unknown) {
    if (reportedSystemCode(cause) === "ENOENT") return false;
    throw cause;
  }
};
