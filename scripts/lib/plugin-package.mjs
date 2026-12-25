import { mkdir } from "node:fs/promises";
import { join } from "node:path";

export function pluginPackageMetadata(manifest, lock) {
  if (
    lock.lockfileVersion !== 3 ||
    lock.name !== manifest.name ||
    lock.version !== manifest.version ||
    lock.packages?.[""]?.version !== manifest.version
  )
    throw new Error("Plugin packaging requires the matching v3 package lock");

  const packageJson = { ...manifest };
  delete packageJson.devDependencies;
  delete packageJson.overrides;
  if (packageJson.scripts !== undefined) {
    packageJson.scripts = { ...packageJson.scripts };
    delete packageJson.scripts.prepare;
  }
  packageJson.bundleDependencies = Object.keys(manifest.dependencies ?? {});
  const root = { ...lock.packages[""] };
  delete root.devDependencies;
  const shrinkwrap = {
    ...lock,
    packages: Object.fromEntries(
      Object.entries(lock.packages).filter(([, entry]) => entry.dev !== true),
    ),
  };
  shrinkwrap.packages[""] = root;
  for (const [name, rule] of Object.entries(manifest.overrides ?? {})) {
    const matches = Object.entries(lock.packages).filter(
      ([path]) =>
        path === `node_modules/${name}` ||
        path.endsWith(`/node_modules/${name}`),
    );
    const unproven = () =>
      new Error(`Cannot omit a runtime or unresolved override: ${name}`);
    if (matches.length === 0) throw unproven();

    for (const [parentPath, parent] of matches) {
      if (parent.dev === true) continue;
      if (rule === null || typeof rule !== "object" || Array.isArray(rule))
        throw unproven();
      const pins = Object.entries(rule);
      if (pins.length === 0) throw unproven();
      const dependencies = { ...parent.dependencies };
      for (const [child, version] of pins) {
        if (!Object.hasOwn(dependencies, child) || typeof version !== "string")
          throw unproven();
        const path = resolveLockedDependency(
          shrinkwrap.packages,
          parentPath,
          child,
        );
        const locked =
          path === undefined ? undefined : shrinkwrap.packages[path];
        if (
          locked?.version !== version ||
          typeof locked.integrity !== "string" ||
          locked.integrity.length === 0
        )
          throw unproven();
        dependencies[child] = version;
      }
      shrinkwrap.packages[parentPath] = { ...parent, dependencies };
    }
  }

  return { packageJson, shrinkwrap };
}

const PLUGIN_PLATFORMS = new Set(["darwin", "linux", "win32"]);
const PLUGIN_ARCHITECTURES = new Set(["arm64", "x64"]);

const supportsPluginHost = (entry) =>
  (entry.os ?? []).some((os) => PLUGIN_PLATFORMS.has(os)) &&
  (entry.cpu ?? []).some((cpu) => PLUGIN_ARCHITECTURES.has(cpu));

const resolveLockedDependency = (packages, parentPath, name) => {
  let base = parentPath;
  for (;;) {
    const candidate = `${base === "" ? "" : `${base}/`}node_modules/${name}`;
    if (packages[candidate] !== undefined) return candidate;
    if (base === "") return undefined;
    const index = base.lastIndexOf("/node_modules/");
    base = index === -1 ? "" : base.slice(0, index);
  }
};

export function pluginPlatformPackages(shrinkwrap) {
  const packages = shrinkwrap.packages;
  const required = new Map();
  for (const [parentPath, parent] of Object.entries(packages)) {
    if (parentPath === "" || parent.dev === true) continue;
    for (const name of Object.keys(parent.optionalDependencies ?? {})) {
      const path = resolveLockedDependency(packages, parentPath, name);
      const locked = path === undefined ? undefined : packages[path];
      if (locked === undefined) {
        throw new Error(`Plugin platform dependency is not locked: ${name}`);
      }
      if (locked.os === undefined && locked.cpu === undefined) continue;
      if (!supportsPluginHost(locked)) continue;
      if (locked.version === undefined || locked.integrity === undefined)
        throw new Error(`Plugin platform dependency is not locked: ${name}`);
      required.set(path, {
        name,
        path,
        version: locked.version,
        integrity: locked.integrity,
      });
    }
  }
  return [...required.values()].sort((left, right) =>
    left.path.localeCompare(right.path),
  );
}

const missingVersion = (cause) => {
  if (cause?.name !== "VerifierCommandExitError" || cause.code !== 1)
    return false;
  try {
    return JSON.parse(cause.snapshot.stdout.text)?.error?.code === "ETARGET";
  } catch {
    return false;
  }
};

export async function packPluginPlatforms(packages, directory, commands) {
  if (packages.length === 0) return [];
  const spec = ({ name, version }) => `${name}@${version}`;
  const requested = new Set(packages.map(spec));
  const pack = (...options) =>
    commands.execNpm(
      [
        "pack",
        ...options,
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        directory,
        ...requested,
      ],
      { cwd: directory },
    );
  const { stdout } = await pack("--prefer-offline").catch((cause) => {
    if (!missingVersion(cause)) throw cause;
    return pack();
  });
  const archives = JSON.parse(stdout);
  if (
    !Array.isArray(archives) ||
    archives.length !== requested.size ||
    archives.some(
      (entry) =>
        typeof entry?.filename !== "string" || entry.filename.length === 0,
    ) ||
    new Set(archives.map(({ filename }) => filename)).size !== requested.size
  )
    throw new Error(
      "Expected one distinct archive per requested plugin platform package",
    );
  const bySpec = new Map(archives.map((archive) => [spec(archive), archive]));
  return packages.map((locked) => {
    const archive = bySpec.get(spec(locked));
    if (archive?.integrity !== locked.integrity)
      throw new Error(
        `Plugin platform archive differs from the lock: ${locked.name}`,
      );
    return { path: locked.path, filename: archive.filename };
  });
}

export async function extractPluginPlatforms(
  archives,
  directory,
  stagingDirectory,
  commands,
) {
  const pairs = [];
  for (const { path, filename } of archives) {
    const archive = join(directory, filename);
    const destination = join(stagingDirectory, path);
    await mkdir(destination, { recursive: true });
    if (process.platform === "win32") {
      await commands.exec("tar", [
        "-xzf",
        archive,
        "-C",
        destination,
        "--strip-components=1",
      ]);
    } else pairs.push(archive, destination);
  }
  if (pairs.length === 0) return;
  await commands.exec("/bin/sh", [
    "-c",
    `while [ "$#" -gt 0 ]; do
  tar -xzf "$1" -C "$2" --strip-components=1 || {
    status=$?
    printf 'Failed to extract %s into %s\\n' "$1" "$2" >&2
    exit "$status"
  }
  shift 2
done`,
    "extract-plugin-platforms",
    ...pairs,
  ]);
}
