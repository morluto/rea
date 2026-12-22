import { lstat, readFile } from "node:fs/promises";
import { join, posix } from "node:path";

export async function portableDependencies(root, lock, platform, architecture) {
  const platformMismatch = (entry) =>
    !matchesPlatform(entry.os, platform) ||
    !matchesPlatform(entry.cpu, architecture) ||
    (platform === "win32" && Boolean(entry.libc));
  const installedManifests = new Map();
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path || entry.dev) continue;
    const source = join(root, path);
    try {
      installedManifests.set(
        path,
        await readFile(join(source, "package.json"), "utf8"),
      );
    } catch (cause) {
      if (cause.code !== "ENOENT") {
        installedManifests.set(path, cause);
        continue;
      }
      try {
        await lstat(source);
      } catch (probe) {
        if (probe.code === "ENOENT") continue;
        throw probe;
      }
      installedManifests.set(path, cause);
    }
  }

  const enabled = new Set();
  function visit(owner) {
    if (enabled.has(owner)) return;
    enabled.add(owner);
    const entry = lock.packages[owner];
    for (const name of Object.keys({
      ...entry.dependencies,
      ...entry.optionalDependencies,
    })) {
      const path = resolveDependency(owner, name, lock.packages);
      const optional = Object.hasOwn(entry.optionalDependencies ?? {}, name);
      if (optional && platformMismatch(lock.packages[path])) continue;
      if (owner === "" && optional && !installedManifests.has(path)) continue;
      visit(path);
    }
  }
  visit("");

  const dependencies = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path || entry.dev) continue;
    if (!installedManifests.has(path)) {
      const optionalAtRuntime = entry.optional || entry.devOptional;
      if (
        (entry.optional && platformMismatch(entry)) ||
        (optionalAtRuntime && !enabled.has(path))
      )
        continue;
      throw new Error(`Installed dependency is missing: ${path}`);
    }
    const contents = installedManifests.get(path);
    if (typeof contents !== "string") throw contents;
    const installed = JSON.parse(contents);
    if (installed.version !== entry.version)
      throw new Error(
        `Installed dependency differs from the lockfile: ${path}`,
      );
    dependencies.push({ path, version: installed.version });
  }
  return dependencies;
}

function resolveDependency(owner, name, packages) {
  let parent = owner;
  for (;;) {
    const candidate = posix.join(parent, "node_modules", name);
    if (
      posix.basename(parent) !== "node_modules" &&
      Object.hasOwn(packages, candidate)
    )
      return candidate;
    if (parent === "")
      throw new Error(
        `Lockfile dependency is missing: ${owner || "root"} -> ${name}`,
      );
    const next = posix.dirname(parent);
    parent = next === "." ? "" : next;
  }
}

function matchesPlatform(selectors, value) {
  if (selectors === undefined) return true;
  const list = typeof selectors === "string" ? [selectors] : selectors;
  if (list.length === 1 && list[0] === "any") return true;
  if (list.includes(`!${value}`)) return false;
  return (
    list.every((selector) => selector.startsWith("!")) || list.includes(value)
  );
}
