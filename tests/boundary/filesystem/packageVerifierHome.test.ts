import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { verifyPackageUpdate } from "../../../scripts/verify-package-update.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("keeps package setup and skill targets out of inherited client directories", async () => {
  const root = await createTestTempDirectory("rea-package-home-");
  const home = join(root, "update-home");
  const outside = join(root, "outside");
  const inherited = {
    KIMI_CODE_HOME: outside,
    QODER_CONFIG_DIR: outside,
    HERMES_HOME: outside,
    KIRO_HOME: outside,
    DSH_HOME: outside,
    DSH_AGENTS_HOME: outside,
    FACTORY_HOME_OVERRIDE: outside,
    VSCODE_PORTABLE: outside,
    QWEN_CODE_TRUSTED_FOLDERS_PATH: outside,
    OPENCODE_CONFIG: outside,
    CODEX_HOME: outside,
    Hermes_Home: outside,
    npm_config_cache: outside,
  };
  const packageRoot = join(root, "package");
  const tarball = join(root, "release.tgz");
  await mkdir(join(packageRoot, "dist"), { recursive: true });
  await writeFile(
    join(packageRoot, "package.json"),
    JSON.stringify({ name: "rea-agents", version: "7.0.0" }),
  );
  await writeFile(
    join(packageRoot, "dist", "generatedPackageMetadata.js"),
    'export const generated = { version: "7.0.0" };',
  );
  await writeFile(tarball, "archive");
  const observed = new Error("Observed the package environment");
  let environment: NodeJS.ProcessEnv | undefined;
  await expect(
    verifyPackageUpdate({
      prefix: join(root, "prefix"),
      packageRoot,
      tarball,
      workspace: root,
      environment: inherited,
      commands: {
        async exec(_command, _args, options) {
          environment = options?.env;
          throw observed;
        },
      },
    }),
  ).rejects.toBe(observed);
  if (!environment) throw new Error("Missing package environment");
  expect(environment.CODEX_HOME).toBe(join(home, ".codex"));
  expect(environment.npm_config_cache).toBe(outside);
  expect(environment.Hermes_Home).toBe(
    process.platform === "win32" ? undefined : outside,
  );
  expect(
    Object.entries(environment).filter(
      ([key, value]) =>
        value === outside &&
        key !== "npm_config_cache" &&
        key !== "Hermes_Home",
    ),
  ).toEqual([]);
});
