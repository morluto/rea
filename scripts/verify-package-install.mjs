import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { runSettledConcurrent } from "./lib/verify-package-core.mjs";

const isActionsRunner = (environment, os) =>
  environment.GITHUB_ACTIONS === "true" && environment.RUNNER_OS === os;

export const packageInstallEnvironment = (environment) =>
  isActionsRunner(environment, "macOS")
    ? { ...environment, UV_THREADPOOL_SIZE: "4" }
    : environment;

const withSemiSpace = (environment, sizeMiB) => ({
  ...environment,
  NODE_OPTIONS: [`--max-semi-space-size=${sizeMiB}`, environment.NODE_OPTIONS]
    .filter(Boolean)
    .join(" "),
});

export const tarballEnvironment = (environment) =>
  isActionsRunner(environment, "macOS") ||
  (isActionsRunner(environment, "Linux") && environment.RUNNER_ARCH === "ARM64")
    ? withSemiSpace(environment, 16)
    : environment;

export async function verifyPackageInstall({
  installSpec,
  prefix,
  workspace,
  environment,
  commands,
}) {
  const readInstalledCapability = async (installedPrefix) => {
    const capabilityUrl = pathToFileURL(
      join(
        installedPrefix,
        "lib/node_modules/rea-agents/dist/process/capture/ProcessCaptureCapability.js",
      ),
    ).href;
    const { stdout } = await commands.exec(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `const { probeProcessCaptureCapability } = await import(${JSON.stringify(capabilityUrl)}); process.stdout.write(JSON.stringify(await probeProcessCaptureCapability()));`,
      ],
      { env: environment },
    );
    return JSON.parse(stdout);
  };

  const cli = join(prefix, "bin", "rea");
  const packageRunnerCli = join(prefix, "bin", "rea-agents");
  const npmEnvironment = tarballEnvironment(environment);
  const installEnvironment = packageInstallEnvironment(npmEnvironment);
  const install = (destination, ...options) =>
    commands.execNpm(
      [
        "install",
        "--global",
        "--ignore-scripts",
        ...options,
        "--no-audit",
        "--no-fund",
        "--prefix",
        destination,
        installSpec,
      ],
      { env: installEnvironment },
    );
  const verifyInstalledPackage = async () => {
    await install(prefix, "--omit=dev", "--install-strategy=nested");
    const help = await commands.run(packageRunnerCli, ["--help"], environment);
    if (!help.includes("setup"))
      throw new Error("packaged rea-agents alias did not expose setup");
    const processCaptureCapability = await readInstalledCapability(prefix);
    if (processCaptureCapability.available !== true)
      throw new Error(
        `packaged PTY backend failed without lifecycle scripts: ${JSON.stringify(processCaptureCapability)}`,
      );
  };
  const verifyWithoutOptionalPty = async () => {
    const noOptionalPrefix = join(workspace, "prefix-no-optional");
    await install(noOptionalPrefix, "--prefer-offline", "--omit=optional");
    const noOptionalCli = join(noOptionalPrefix, "bin", "rea");
    await rm(
      join(
        noOptionalPrefix,
        "lib/node_modules/rea-agents/node_modules/@lydell",
        `node-pty-${process.platform}-${process.arch}`,
      ),
      { recursive: true, force: true },
    );
    const noOptionalCapability =
      await readInstalledCapability(noOptionalPrefix);
    if (
      !(await commands.run(noOptionalCli, ["--help"], environment)).includes(
        "setup",
      ) ||
      noOptionalCapability.available !== false
    )
      throw new Error(
        `packaged CLI did not degrade without the optional PTY binary: ${JSON.stringify(noOptionalCapability)}`,
      );
  };
  const repack = () =>
    verifyInstalledPackageCanRepack(commands, prefix, environment);
  if (process.platform === "linux") {
    await runSettledConcurrent(
      [
        async () => {
          await verifyInstalledPackage();
          await repack();
        },
        verifyWithoutOptionalPty,
      ],
      2,
      (verify) => verify(),
    );
  } else {
    await verifyInstalledPackage();
    await verifyWithoutOptionalPty();
    await repack();
  }
  return { cli, packageRunnerCli };
}

const verifyInstalledPackageCanRepack = async (
  commands,
  prefix,
  environment,
) => {
  const repackEnvironment = isActionsRunner(environment, "macOS")
    ? { ...withSemiSpace(environment, 8), UV_THREADPOOL_SIZE: "1" }
    : tarballEnvironment(environment);
  const installedPackageRoot = join(prefix, "lib/node_modules/rea-agents");
  const repackedTarball = (
    await commands.execNpm(["pack", "--silent"], {
      cwd: installedPackageRoot,
      env: repackEnvironment,
    })
  ).stdout.trim();
  await rm(join(installedPackageRoot, repackedTarball), { force: true });
};
