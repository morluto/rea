import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const REMEDIATION = "Run `npm ci --include=dev`, then retry.";

const LOCKFILE_REMEDIATION =
  "If the dependency changes are intentional, run `npm install --include=dev` to update the lockfile. Otherwise restore a matching package.json and package-lock.json, then retry.";

const parsePackageJson = (contents) =>
  JSON.parse(contents.replace(/^\uFEFF/u, ""));

const readJson = async (path) => parsePackageJson(await readFile(path, "utf8"));

const DECLARATION_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
];

const directDeclarationProblems = (manifest, lockedRoot) =>
  DECLARATION_FIELDS.flatMap((kind) => {
    const declared = manifest[kind] ?? {};
    const locked = lockedRoot[kind] ?? {};
    return [...new Set([...Object.keys(declared), ...Object.keys(locked)])]
      .sort()
      .flatMap((name) => {
        const manifestSpec = Object.hasOwn(declared, name)
          ? declared[name]
          : undefined;
        const lockSpec = Object.hasOwn(locked, name) ? locked[name] : undefined;
        return manifestSpec === lockSpec
          ? []
          : [
              `${kind}.${name}: package.json has ${JSON.stringify(manifestSpec) ?? "(missing)"}, package-lock.json has ${JSON.stringify(lockSpec) ?? "(missing)"}`,
            ];
      });
  });

const report = (header, problems, remediation) => {
  process.stderr.write(
    `${header}:\n${problems.map((problem) => `- ${problem}`).join("\n")}\n${remediation}\n`,
  );
  process.exitCode = 1;
};

const directDependencies = (rootPackage) => ({
  ...rootPackage.dependencies,
  ...rootPackage.devDependencies,
});

const installedPackageKey = (name) => `node_modules/${name}`;

const dependencyInstallProblems = (
  root,
  rootLock,
  rootPackage,
  installedLock,
) => {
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
      let installedManifest;
      try {
        installedManifest = parsePackageJson(contents);
      } catch {
        return [`${name}: installed package.json is not valid JSON`];
      }
      const installedVersion = installedManifest?.version;
      if (typeof installedVersion !== "string" || installedVersion.length === 0)
        return [`${name}: installed package.json has no version`];
      if (installedVersion !== expected)
        return [
          `${name}: installed package.json version ${JSON.stringify(installedVersion)}, expected ${expected}`,
        ];
      const expectedName = rootLock.packages[key].name ?? name;
      if (installedManifest.name !== expectedName)
        return [
          `${name}: installed package.json name ${JSON.stringify(installedManifest.name) ?? "(missing)"}, expected ${expectedName}`,
        ];
      return [];
    });
};

export const checkDependencyInstall = async () => {
  const root = process.cwd();
  try {
    const [manifest, rootLock] = await Promise.all([
      readJson(resolve(root, "package.json")),
      readJson(resolve(root, "package-lock.json")),
    ]);
    const rootPackage = rootLock.packages?.[""];
    if (rootPackage === undefined) {
      report(
        "Cannot verify direct dependencies",
        ["package-lock.json does not contain a root package entry"],
        LOCKFILE_REMEDIATION,
      );
      return;
    }
    const declarations = directDeclarationProblems(manifest, rootPackage);
    if (declarations.length > 0) {
      report(
        "Direct dependency declarations differ between package.json and package-lock.json",
        declarations,
        LOCKFILE_REMEDIATION,
      );
      return;
    }
    const installedLock = await readJson(
      resolve(root, "node_modules/.package-lock.json"),
    );
    const problems = dependencyInstallProblems(
      root,
      rootLock,
      rootPackage,
      installedLock,
    );
    if (problems.length > 0)
      report("Direct dependency installation is stale", problems, REMEDIATION);
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : "unreadable lockfile";
    process.stderr.write(
      `Could not verify the installed direct dependencies: ${reason}\n${REMEDIATION}\n`,
    );
    process.exitCode = 1;
  }
};

if (import.meta.main) await checkDependencyInstall();
