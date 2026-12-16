import { readFileSync, statSync } from "node:fs";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REMEDIATION = "Run `npm ci --include=dev`, then retry.";

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

const directDependencies = (rootPackage) => ({
  ...rootPackage.dependencies,
  ...rootPackage.devDependencies,
});

const installedPackageKey = (name) => `node_modules/${name}`;

const dependencyInstallProblems = (root, rootLock, installedLock) => {
  const rootPackage = rootLock.packages?.[""];
  if (rootPackage === undefined)
    return ["package-lock.json does not contain a root package entry"];
  const installedPackages = installedLock.packages ?? {};
  return Object.keys(directDependencies(rootPackage))
    .sort()
    .flatMap((name) => {
      const key = installedPackageKey(name);
      const expected = rootLock.packages?.[key]?.version;
      const actual = installedPackages[key]?.version;
      if (expected === undefined)
        return [`${name}: missing resolved version in package-lock.json`];
      if (actual === undefined)
        return [`${name}: missing from the installed dependency lockfile`];
      const lockedIntegrity = rootLock.packages[key].integrity;
      const installedIntegrity = installedPackages[key].integrity;
      if (
        actual === expected &&
        lockedIntegrity &&
        installedIntegrity &&
        lockedIntegrity !== installedIntegrity
      )
        return [
          `${name}: installed archive integrity differs from package-lock.json`,
        ];
      if (actual !== expected)
        return [`${name}: installed ${actual}, expected ${expected}`];
      const manifestPath = resolve(root, key, "package.json");
      const manifest = statSync(manifestPath, { throwIfNoEntry: false });
      if (!manifest?.isFile())
        return [`${name}: installed package.json is missing`];
      const contents = readFileSync(manifestPath, "utf8");
      let installedVersion;
      try {
        installedVersion = JSON.parse(contents)?.version;
      } catch {
        return [`${name}: installed package.json is not valid JSON`];
      }
      if (typeof installedVersion !== "string" || installedVersion.length === 0)
        return [`${name}: installed package.json has no version`];
      return installedVersion === expected
        ? []
        : [
            `${name}: installed package.json version ${JSON.stringify(installedVersion)}, expected ${expected}`,
          ];
    });
};

const main = async () => {
  const root = process.cwd();
  try {
    const [rootLock, installedLock] = await Promise.all([
      readJson(resolve(root, "package-lock.json")),
      readJson(resolve(root, "node_modules/.package-lock.json")),
    ]);
    const problems = dependencyInstallProblems(root, rootLock, installedLock);
    if (problems.length === 0) return;
    process.stderr.write(
      `Direct dependency installation is stale:\n${problems.map((problem) => `- ${problem}`).join("\n")}\n${REMEDIATION}\n`,
    );
    process.exitCode = 1;
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : "unreadable lockfile";
    process.stderr.write(
      `Could not verify the installed direct dependencies: ${reason}\n${REMEDIATION}\n`,
    );
    process.exitCode = 1;
  }
};

const isMain = () => {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return process.argv[1] === fileURLToPath(import.meta.url);
  }
};

if (isMain()) await main();
