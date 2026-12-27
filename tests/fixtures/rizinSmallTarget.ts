import { copyFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { createTestTempDirectory } from "./temporaryDirectory.js";

const MAX_TARGET_BYTES = 20 * 1024 * 1024;

const platformCandidates = (): readonly string[] => {
  switch (process.platform) {
    case "win32": {
      const systemRoot = process.env["SystemRoot"] ?? "C:\\Windows";
      return [
        join(systemRoot, "System32", "cmd.exe"),
        "C:\\Windows\\System32\\cmd.exe",
      ];
    }
    case "darwin":
      return ["/bin/bash"];
    default:
      return ["/usr/bin/bash", "/bin/bash", "/bin/sh"];
  }
};

const findRealExecutable = async (): Promise<string> => {
  for (const candidate of platformCandidates()) {
    const info = await stat(candidate).catch(() => undefined);
    if (info === undefined || !info.isFile()) continue;
    if (info.size === 0 || info.size > MAX_TARGET_BYTES) continue;
    return candidate;
  }
  throw new Error(
    "No real host executable under 20 MiB found for the Rizin target fixture",
  );
};

export const createSmallRizinTarget = async (): Promise<string> => {
  const executable = await findRealExecutable();
  const directory = await createTestTempDirectory("rea-rizin-target-");
  const target = join(
    directory,
    process.platform === "win32" ? "target.exe" : "target",
  );
  await copyFile(executable, target);
  return target;
};
