import {
  machoCpuSubtypeBase,
  machoKnownArchitectureName,
} from "../../domain/apple/machoCpuIdentity.js";
import type { UniversalMachOSliceIdentity } from "../../domain/binaryTargetTypes.js";

export interface CodeSignArchitecture {
  readonly name: string;
  readonly selector: string;
}

const codeSignArchitectureNamed = (name: string): CodeSignArchitecture => ({
  name,
  selector: name,
});

export const codeSignArchitectureForTarget = (
  architecture: string,
): CodeSignArchitecture =>
  codeSignArchitectureNamed(architecture === "x86" ? "i386" : architecture);

const PORTABLE_CODESIGN_NAMES: ReadonlySet<string> = new Set([
  "i386",
  "x86_64",
  "arm64",
  "arm64e",
  "arm64_32",
]);

const codeSignArchitecture = (
  cpuType: number,
  base: number,
  capabilities: number,
): CodeSignArchitecture | undefined => {
  if (
    capabilities !== 0 &&
    !(
      cpuType === 0x0100000c &&
      (base === 2 || base === 12) &&
      (capabilities & 0xf0) === 0x80
    ) &&
    !(cpuType === 0x01000007 && capabilities === 0x80)
  )
    return undefined;
  const name = machoKnownArchitectureName(cpuType, base);
  if (name === undefined) return undefined;
  return PORTABLE_CODESIGN_NAMES.has(name)
    ? codeSignArchitectureNamed(name)
    : { name, selector: `${String(cpuType)},${String(base)}` };
};

type SelectedSlice =
  | { readonly status: "absent" | "unmapped" }
  | {
      readonly status: "selected";
      readonly architecture: CodeSignArchitecture;
    };

export const codeSignSliceInventory = (
  slices: readonly UniversalMachOSliceIdentity[] | undefined,
  offset: number,
) => {
  const architectures: CodeSignArchitecture[] = [];
  let selected: SelectedSlice = { status: "absent" };
  const seen = new Map<number, Set<number>>();
  for (const slice of slices ?? []) {
    const { cpuType, cpuSubtype } = slice;
    const base = machoCpuSubtypeBase(cpuSubtype);
    let subtypes = seen.get(cpuType);
    if (subtypes === undefined) {
      subtypes = new Set();
      seen.set(cpuType, subtypes);
    }
    const architecture = subtypes.has(base)
      ? undefined
      : codeSignArchitecture(cpuType, base, cpuSubtype >>> 24);
    subtypes.add(base);
    if (architecture !== undefined) architectures.push(architecture);
    if (slice.offset === offset && selected.status === "absent") {
      selected =
        architecture === undefined
          ? { status: "unmapped" }
          : { status: "selected", architecture };
    }
  }
  return {
    selected,
    architectures,
    unknownSlices: architectures.length !== slices?.length,
  };
};

export const reportedCodeSignArchitectures = (
  format: string | null,
  fallback: readonly string[],
): {
  readonly described: string | null;
  readonly architectures: readonly CodeSignArchitecture[];
} => {
  const thin = "Mach-O thin ";
  if (format?.startsWith(thin) === true)
    return {
      described:
        /^\(([^)\r\n]+)\)$/u.exec(format.slice(thin.length))?.[1] ?? null,
      architectures: [],
    };
  const universal = /^Mach-O universal \(([^)\r\n]+)\)$/u.exec(
    format ?? "",
  )?.[1];
  const names = universal
    ?.split(/\s+/u)
    .filter((architecture) => /^[A-Za-z][A-Za-z0-9_.]*$/u.test(architecture));
  return {
    described: null,
    architectures:
      names !== undefined && names.length > 0
        ? [...new Set(names)].map(codeSignArchitectureNamed)
        : fallback.map(codeSignArchitectureForTarget),
  };
};
