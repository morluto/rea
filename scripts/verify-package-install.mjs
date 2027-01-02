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

export const tarballEnvironment = (
  environment,
  { linuxArm64SemiSpace = 16 } = {},
) => {
  if (isActionsRunner(environment, "macOS"))
    return withSemiSpace(environment, 16);
  if (
    isActionsRunner(environment, "Linux") &&
    environment.RUNNER_ARCH === "ARM64"
  )
    return withSemiSpace(environment, linuxArm64SemiSpace);
  return environment;
};

export const runInstalledProbes = (first, second) =>
  runSettledConcurrent(
    [first, second],
    process.platform === "darwin" ? 2 : 1,
    (probe) => probe(),
  );

const readInstalledCapability = async (
  commands,
  environment,
  installedPrefix,
) => {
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

export async function verifyPackageInstall({
  installSpec,
  prefix,
  workspace,
  environment,
  commands,
}) {
  const cli = join(prefix, "bin", "rea");
  const packageRunnerCli = join(prefix, "bin", "rea-agents");
  const npmEnv = tarballEnvironment(environment, { linuxArm64SemiSpace: 8 });
  const installEnvironment = packageInstallEnvironment(npmEnv);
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
  const readHelp = (executable) =>
    commands.run(executable, ["--help"], environment);
  const verifyInstalledPackage = async () => {
    await install(prefix, "--omit=dev", "--install-strategy=nested");
    await runInstalledProbes(
      async () => {
        const help = await readHelp(packageRunnerCli);
        if (!help.includes("setup"))
          throw new Error("packaged rea-agents alias did not expose setup");
      },
      async () => {
        const capability = await readInstalledCapability(
          commands,
          environment,
          prefix,
        );
        if (capability.available !== true)
          throw new Error(
            `packaged PTY backend failed without lifecycle scripts: ${JSON.stringify(capability)}`,
          );
      },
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
    let noOptionalCapability, help;
    await runInstalledProbes(
      async () => {
        noOptionalCapability = await readInstalledCapability(
          commands,
          environment,
          noOptionalPrefix,
        );
      },
      async () => {
        help = await readHelp(noOptionalCli);
      },
    );
    if (!help.includes("setup") || noOptionalCapability.available !== false)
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
    : tarballEnvironment(environment, { linuxArm64SemiSpace: 4 });
  const installedPackageRoot = join(prefix, "lib/node_modules/rea-agents");
  const repackedTarball = (
    await commands.execNpm(["pack", "--silent"], {
      cwd: installedPackageRoot,
      env: repackEnvironment,
    })
  ).stdout.trim();
  await rm(join(installedPackageRoot, repackedTarball), { force: true });
};
