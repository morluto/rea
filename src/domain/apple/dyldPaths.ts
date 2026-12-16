import { parentPath } from "../inventoryParentPath.js";
import type {
  DylibTreeEntry,
  DylibTreeView,
  MachoSlice,
} from "./dylibResolution.js";
import {
  machoArchitectureFamily,
  machoCpuSubtypeBase,
  machoKnownArm64Subtype,
  machoKnownX86_64Subtype,
} from "./machoCpuIdentity.js";

const MAX_SYMLINK_HOPS = 32;

export type PathLookup =
  | { readonly kind: "file"; readonly path: string }
  | {
      readonly kind: "undetermined";
      readonly path: string;
      readonly targetHex: string;
    }
  | { readonly kind: "absent" | "escapes" | "not-file" };

/**
 * Resolve a root-relative path one segment at a time, as `open` would:
 * symlinks are followed inside the root, `..` applies to the real parent,
 * and any escape above the root or through an absolute link stops.
 */
export const resolveTreePath = async (
  view: DylibTreeView,
  input: string,
): Promise<PathLookup> => {
  const pending = segmentsOf(input).reverse();
  const resolved: string[] = [];
  let last: DylibTreeEntry | undefined;
  let hops = 0;
  while (pending.length > 0) {
    const segment = pending.pop() ?? "";
    if (segment === ".") continue;
    if (segment === "..") {
      if (resolved.length === 0) return { kind: "escapes" };
      resolved.pop();
      last = { kind: "directory" };
      continue;
    }
    const path = [...resolved, segment].join("/");
    const entry = await view.entry(path);
    if (entry === undefined) return { kind: "absent" };
    if (entry.kind === "symlink") {
      if (entry.target === null)
        return { kind: "undetermined", path, targetHex: entry.targetHex };
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) return { kind: "absent" };
      if (entry.target.startsWith("/")) return { kind: "escapes" };
      // Resolve the target before the unconsumed suffix without spreading it.
      for (const part of segmentsOf(entry.target).reverse()) pending.push(part);
      continue;
    }
    if (entry.kind === "file" && pending.length > 0) return { kind: "absent" };
    resolved.push(segment);
    last = entry;
  }
  return last?.kind === "file"
    ? { kind: "file", path: resolved.join("/") }
    : { kind: "not-file" };
};

const segmentsOf = (path: string): string[] => {
  const segments = path.split("/").filter((segment) => segment !== "");
  // a trailing slash requires a directory, just like a final dot component.
  if (path.endsWith("/")) segments.push(".");
  return segments;
};

export const joinPath = (directory: string, rest: string): string =>
  directory === "" ? rest : rest === "" ? directory : `${directory}/${rest}`;

export type Expansion = {
  /** Recognized dyld token, owned by the same parse that expands the path. */
  readonly prefix?: "loader_path" | "executable_path";
} & (
  | {
      readonly scope: "target";
      /** Source-facing expansion retained in candidate Evidence. */
      readonly path: string;
      /** Root-relative lookup identity when `path` is an absolute source path. */
      readonly lookupPath?: string;
    }
  | { readonly scope: "outside"; readonly path: string }
  | { readonly scope: "undetermined"; readonly path: string }
);

/** Expand one dyld path prefix relative to its owning image. */
export const expandPrefix = (
  raw: string,
  context: {
    readonly ownerDirectory: string;
    readonly executable: string | null;
    readonly rootRelativePath: (absolutePath: string) => string | undefined;
  },
): Expansion => {
  // Load-command paths can contain line terminators; the suffix is not a text line.
  const variable = /^@(executable_path|loader_path)(?:\/(.*))?$/su.exec(raw);
  if (variable !== null) {
    const rest = variable[2] ?? "";
    if (variable[1] === "loader_path")
      return {
        scope: "target",
        path: joinPath(context.ownerDirectory, rest),
        prefix: "loader_path",
      };
    return context.executable === null
      ? { scope: "undetermined", path: raw, prefix: "executable_path" }
      : {
          scope: "target",
          path: joinPath(parentPath(context.executable), rest),
          prefix: "executable_path",
        };
  }
  if (raw.startsWith("/")) {
    const lookupPath = context.rootRelativePath(raw);
    return lookupPath === undefined
      ? { scope: "outside", path: raw }
      : { scope: "target", path: raw, lookupPath };
  }
  return { scope: "undetermined", path: raw };
};

/**
 * Slices a process may load, best first, following dyld's graded
 * architectures: an x86_64h process also accepts generic x86_64.
 */
const COMPATIBLE_ARCHITECTURES: Readonly<Record<string, readonly string[]>> = {
  x86_64h: ["x86_64h", "x86_64"],
};

/**
 * On Apple silicon Macs dyld itself is arm64e and starts every arm64 process
 * with pointer-authentication keys off (DyldProcessConfig getMainArchs), so it
 * grades that process's slices by load_arm64e_keysOff: arm64e, arm64e ABI v1,
 * arm64, then arm64 v8 (mach_o/GradedArchitectures.cpp). An arm64 subtype
 * matches only exactly, high byte included (Architecture::operator==), so an
 * unversioned arm64e slice is not loadable there.
 *
 * Only macOS (1) and Mac Catalyst (6) processes establish that loader. Other
 * platforms keep plain arm64 grading: the iOS simulator's dyld_sim is plain
 * arm64, and iOS-family devices may be A11 or earlier.
 */
const ARM64_CPU_TYPE = 0x0100000c;
const ARM64_KEYS_OFF_SUBTYPES: readonly number[] = [
  0x80000002, 0x81000002, 0, 1,
];
const ARM64E_DYLD_PLATFORMS: ReadonlySet<number> = new Set([1, 6]);

/** ARM32 subtype preference rows from dyld's CPU_SUBTYPE_ARM compatibility table. */
const ARM32_CPU_TYPE = 12;
const ARM32_SUBTYPE_PREFERENCES: Readonly<Record<number, readonly number[]>> = {
  0: [0],
  5: [5, 0],
  6: [6, 7, 5, 0],
  7: [7, 5, 0],
  8: [8, 7, 5, 0],
  9: [9, 6, 7, 5, 0],
  10: [10, 9, 6, 7, 5, 0],
  11: [11, 9, 10, 6, 7, 5, 0],
  12: [12],
};

/** A display-family fallback does not establish a raw subtype's identity. */
const knownSubtype = (
  slice: Pick<MachoSlice, "cpu_type" | "cpu_subtype">,
): boolean => {
  if (slice.cpu_type === 0x0100000c)
    return machoKnownArm64Subtype(slice.cpu_subtype) !== undefined;
  if (slice.cpu_type === 0x01000007)
    return machoKnownX86_64Subtype(slice.cpu_subtype) !== undefined;
  return true;
};

export const compatibleSlice = (
  slices: readonly MachoSlice[],
  process: Pick<MachoSlice, "architecture" | "cpu_type" | "cpu_subtype"> &
    Partial<Pick<MachoSlice, "platforms">>,
):
  | { readonly kind: "selected"; readonly slice: MachoSlice }
  | { readonly kind: "missing" }
  | { readonly kind: "unknown" } => {
  if (process.cpu_type === ARM32_CPU_TYPE) {
    const subtype = machoCpuSubtypeBase(process.cpu_subtype);
    const preferences = ARM32_SUBTYPE_PREFERENCES[subtype];
    if (preferences === undefined)
      return slices.some((item) => item.cpu_type === ARM32_CPU_TYPE)
        ? { kind: "unknown" }
        : { kind: "missing" };
    for (const preferredSubtype of preferences) {
      const slice = slices.find(
        (item) =>
          item.cpu_type === ARM32_CPU_TYPE &&
          machoCpuSubtypeBase(item.cpu_subtype) === preferredSubtype,
      );
      if (slice !== undefined) return { kind: "selected", slice };
    }
    return { kind: "missing" };
  }
  const unknownSlices = slices.some(
    (slice) => slice.cpu_type === process.cpu_type && !knownSubtype(slice),
  );
  if (!knownSubtype(process))
    return slices.some((slice) => slice.cpu_type === process.cpu_type)
      ? { kind: "unknown" }
      : { kind: "missing" };
  const processFamily = machoArchitectureFamily(process.architecture);
  const arm64 =
    process.cpu_type === ARM64_CPU_TYPE && processFamily === "arm64";
  const platforms = process.platforms ?? [];
  const gradingUnknown = arm64 && platforms.length === 0;
  const usesKeysOffGrading =
    arm64 &&
    platforms.length > 0 &&
    platforms.every((platform) => ARM64E_DYLD_PLATFORMS.has(platform));
  let keysOffSlice: MachoSlice | undefined;
  if (usesKeysOffGrading || gradingUnknown) {
    for (const subtype of ARM64_KEYS_OFF_SUBTYPES) {
      keysOffSlice = slices.find(
        (item) =>
          item.cpu_type === ARM64_CPU_TYPE &&
          item.cpu_subtype >>> 0 === subtype,
      );
      if (keysOffSlice !== undefined) break;
    }
    if (usesKeysOffGrading)
      return keysOffSlice === undefined
        ? { kind: unknownSlices ? "unknown" : "missing" }
        : { kind: "selected", slice: keysOffSlice };
  }
  let compatible: MachoSlice | undefined;
  for (const architecture of COMPATIBLE_ARCHITECTURES[processFamily] ?? [
    processFamily,
  ]) {
    compatible = slices.find(
      (item) =>
        knownSubtype(item) &&
        machoArchitectureFamily(item.architecture) === architecture &&
        (processFamily !== "arm64e" ||
          (item.cpu_type === process.cpu_type &&
            machoCpuSubtypeBase(item.cpu_subtype) ===
              machoCpuSubtypeBase(process.cpu_subtype))),
    );
    if (compatible !== undefined) break;
  }
  if (gradingUnknown && compatible !== keysOffSlice) return { kind: "unknown" };
  return compatible === undefined
    ? { kind: unknownSlices ? "unknown" : "missing" }
    : { kind: "selected", slice: compatible };
};
