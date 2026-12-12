import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PRODUCT_IDENTITY } from "../../src/identity.js";
import { npmCmdShim } from "./npmCmdShim.js";
import { createTestTempDirectory } from "./temporaryDirectory.js";

/** Create a package and its platform launcher for tests that resolve REA through PATH. */
export const createOwnedPackageBin = async (prefix: string) => {
  const root = await createTestTempDirectory(prefix);
  const packageRoot = join(root, "node_modules", PRODUCT_IDENTITY.packageName);
  const script = join(packageRoot, "scripts", "rea.mjs");
  await mkdir(dirname(script), { recursive: true });
  await writeFile(
    join(packageRoot, "package.json"),
    JSON.stringify({
      name: PRODUCT_IDENTITY.packageName,
      version: "0.0.0",
    }),
  );
  await writeFile(script, "#!/usr/bin/env node\n");
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  if (process.platform === "win32") {
    await writeFile(
      join(bin, `${PRODUCT_IDENTITY.cliBinary}.cmd`),
      npmCmdShim(
        `..\\node_modules\\${PRODUCT_IDENTITY.packageName}\\scripts\\rea.mjs`,
      ),
    );
  } else {
    await chmod(script, 0o755);
    await symlink(script, join(bin, PRODUCT_IDENTITY.cliBinary));
  }
  return { root, bin, script };
};
