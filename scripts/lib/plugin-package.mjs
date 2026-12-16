/** Project the development manifest and lock into the shared runtime artifact. */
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
  // prepare patches development dependencies in a source checkout and does
  // nothing in an installed package, but npm counts it as an install script
  // and asks every global install to allow it.
  if (packageJson.scripts !== undefined) {
    packageJson.scripts = { ...packageJson.scripts };
    delete packageJson.scripts.prepare;
  }
  // Codex's npm source fetches the archive without installing dependencies.
  // Keep optional Frida outside the bundle so ordinary npm installs can still
  // run its host-specific installer. Native platform binaries are transitive
  // optionals of runtime dependencies; the archive producer adds every
  // supported platform's copy (see pluginPlatformPackages).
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
  // Claude skips installation when the published manifest declares overrides.
  // Move exact runtime dependency pins into the published shrinkwrap and
  // refuse rules that the locked runtime tree cannot represent.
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

// Hosts a plugin archive must run on. npm ci on the producing host filters
// other platforms' optional binaries, so these are restored explicitly.
const PLUGIN_PLATFORMS = new Set(["darwin", "linux", "win32"]);
const PLUGIN_ARCHITECTURES = new Set(["arm64", "x64"]);

const supportsPluginHost = (entry) =>
  (entry.os ?? []).some((os) => PLUGIN_PLATFORMS.has(os)) &&
  (entry.cpu ?? []).some((cpu) => PLUGIN_ARCHITECTURES.has(cpu));

/** Resolve a dependency from a lock path the way Node walks node_modules. */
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

/**
 * List the platform-specific optional packages of the runtime tree that a
 * supported plugin host needs, at the lock path npm would install them.
 */
export function pluginPlatformPackages(shrinkwrap) {
  const packages = shrinkwrap.packages;
  const required = new Map();
  for (const [parentPath, parent] of Object.entries(packages)) {
    if (parentPath === "" || parent.dev === true) continue;
    for (const name of Object.keys(parent.optionalDependencies ?? {})) {
      const path = resolveLockedDependency(packages, parentPath, name);
      const locked = path === undefined ? undefined : packages[path];
      if (locked === undefined) {
        // An unlocked optional that names a platform family member cannot be
        // judged, so refuse rather than ship an archive missing a host binary.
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

/** Pack each missing version once and validate the entire batch before extraction. */
export async function packPluginPlatforms(packages, directory, commands) {
  // With no arguments npm would pack the current directory.
  if (packages.length === 0) return [];
  const spec = ({ name, version }) => `${name}@${version}`;
  const requested = new Set(packages.map(spec));
  const { stdout } = await commands.execNpm(
    [
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      directory,
      ...requested,
    ],
    { cwd: directory },
  );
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
