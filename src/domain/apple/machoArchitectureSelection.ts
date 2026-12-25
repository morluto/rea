import {
  ARM64_32_HOST_SUBTYPE_PREFERENCE,
  ARM64_HOST_SUBTYPE_PREFERENCE,
  machoCpuSubtypeBase,
  machoHostSubtypeRank,
  X86_64_HOST_SUBTYPE_PREFERENCE,
  X86_HOST_SUBTYPE_PREFERENCE,
} from "./machoCpuIdentity.js";
import { err, ok, type Result } from "../result.js";
import type {
  AdmittedMachoSlice,
  MachoSliceSelectionRefusal,
} from "./machoSliceSelection.js";
import type { LipoArchitecture } from "./lipo.js";

const preferredSubtypes = <Subtype extends number>(
  order: readonly Subtype[],
  names: { readonly [Key in Subtype]: string },
): { readonly subtype: Subtype; readonly name: string }[] =>
  order.map((subtype) => ({ subtype, name: names[subtype] }));

interface MachoArchitecturePolicy {
  readonly cpuType: number;
  readonly subtypes: readonly {
    readonly subtype: number;
    readonly name: string;
  }[];
  readonly variantName?: RegExp;
}

export const MACHO_ARCHITECTURE_POLICIES: Readonly<
  Record<string, MachoArchitecturePolicy>
> = {
  x86: {
    cpuType: 7,
    subtypes: preferredSubtypes(X86_HOST_SUBTYPE_PREFERENCE, { 3: "i386" }),
  },
  x86_64: {
    cpuType: 0x01000007,
    subtypes: preferredSubtypes(X86_64_HOST_SUBTYPE_PREFERENCE, {
      3: "x86_64",
    }),
  },
  arm: { cpuType: 12, subtypes: [], variantName: /^arm$/u },
  arm64: {
    cpuType: 0x0100000c,
    subtypes: preferredSubtypes(ARM64_HOST_SUBTYPE_PREFERENCE, {
      0: "arm64",
      2: "arm64e",
      1: "arm64v8",
    }),
    variantName: /^arm64e\.[A-Za-z0-9_]+$/u,
  },
  arm64_32: {
    cpuType: 0x0200000c,
    subtypes: preferredSubtypes(ARM64_32_HOST_SUBTYPE_PREFERENCE, {
      1: "arm64_32",
    }),
  },
};

const SUBTYPES_BY_NAME: ReadonlyMap<
  MachoArchitecturePolicy,
  ReadonlyMap<string, MachoArchitecturePolicy["subtypes"][number]>
> = new Map(
  Object.values(MACHO_ARCHITECTURE_POLICIES).map((policy) => [
    policy,
    new Map(policy.subtypes.map((subtype) => [subtype.name, subtype])),
  ]),
);

const subtypeNamed = (policy: MachoArchitecturePolicy, name: string) =>
  SUBTYPES_BY_NAME.get(policy)?.get(name);

const codeSignArchitectureName = (
  cpuType: number,
  cpuSubtype: number,
): string | undefined => {
  const capabilities = (cpuSubtype >>> 24) & 0xff;
  const base = machoCpuSubtypeBase(cpuSubtype);
  if (
    capabilities !== 0 &&
    !(cpuType === 0x0100000c && base === 2 && (capabilities & 0xf0) === 0x80) &&
    !(cpuType === 0x01000007 && base === 3 && capabilities === 0x80)
  )
    return undefined;
  return Object.values(MACHO_ARCHITECTURE_POLICIES)
    .find((policy) => policy.cpuType === cpuType)
    ?.subtypes.find(({ subtype }) => subtype === base)?.name;
};

export const machoKnownCodeSignSelector = (
  slices: readonly { readonly cpuType: number; readonly cpuSubtype: number }[],
  index: number,
): string | undefined => {
  const slice = slices[index];
  if (slice === undefined) return undefined;
  const base = machoCpuSubtypeBase(slice.cpuSubtype);
  return slices.findIndex(
    (other) =>
      other.cpuType === slice.cpuType &&
      machoCpuSubtypeBase(other.cpuSubtype) === base,
  ) === index
    ? codeSignArchitectureName(slice.cpuType, slice.cpuSubtype)
    : undefined;
};

const selectPreferredArchitecture = (
  policy: MachoArchitecturePolicy,
  available: readonly LipoArchitecture[],
): LipoArchitecture | undefined => {
  let selected: LipoArchitecture | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const architecture of available) {
    if (
      architecture.cpu_type_code !== null &&
      architecture.cpu_type_code !== policy.cpuType
    )
      continue;
    const namedSubtype = subtypeNamed(policy, architecture.name);
    const recognizedName =
      namedSubtype !== undefined || policy.variantName?.test(architecture.name);
    if (
      !recognizedName &&
      (architecture.cpu_type_code === null ||
        architecture.cpu_subtype_base === null)
    )
      continue;
    const subtype = architecture.cpu_subtype_base ?? namedSubtype?.subtype;
    const rank =
      subtype === undefined
        ? policy.subtypes.length
        : machoHostSubtypeRank(policy.cpuType, subtype);
    if (rank >= bestRank) continue;
    selected = architecture;
    bestRank = rank;
  }
  return selected;
};

const machoToolArchitectureName = (
  policy: MachoArchitecturePolicy,
  architecture: LipoArchitecture,
): string => {
  const named = subtypeNamed(policy, architecture.name);
  const actual = policy.subtypes.find(
    ({ subtype }) => subtype === architecture.cpu_subtype_base,
  );
  return named !== undefined && actual !== undefined && named !== actual
    ? actual.name
    : architecture.name;
};

export const architectureBaseName = (architecture: string): string =>
  architecture.replace(/\.v\d+$/u, "");

export interface SelectedLipoArchitecture {
  readonly architecture: LipoArchitecture;
  readonly toolName: string;
}

export const selectLipoArchitecture = (
  request:
    | {
        readonly mode: "admitted";
        readonly architecture: string;
        readonly slice: AdmittedMachoSlice;
      }
    | { readonly mode: "architecture"; readonly architecture: string },
  available: readonly LipoArchitecture[],
): Result<SelectedLipoArchitecture, MachoSliceSelectionRefusal> => {
  const policy = MACHO_ARCHITECTURE_POLICIES[request.architecture];
  const toolName = (record: LipoArchitecture): string =>
    policy === undefined
      ? record.name
      : machoToolArchitectureName(policy, record);
  const spelled =
    request.architecture === "x86" ? "i386" : request.architecture;
  const absent = (
    kind: "architecture_not_present" | "admitted_slice_mismatch",
  ): Result<never, MachoSliceSelectionRefusal> =>
    err({
      kind,
      message: `lipo did not list ${spelled}; refusing to read another slice`,
    });
  const ambiguous = (
    selector: string,
  ): Result<never, MachoSliceSelectionRefusal> =>
    err({
      kind: "ambiguous_architecture",
      message: `lipo listed multiple slices addressable as ${selector}; refusing to associate a slice offset with an ambiguous tool selection`,
    });
  const admitted = request.mode === "admitted";
  let selected: LipoArchitecture | undefined;
  if (admitted || policy === undefined) {
    const matches = available.filter(
      admitted
        ? (candidate) =>
            candidate.file_offset === request.slice.offset &&
            (candidate.size === null || candidate.size === request.slice.size)
        : (candidate) => candidate.name === spelled,
    );
    if (matches.length > 1) return ambiguous(spelled);
    [selected] = matches;
  } else selected = selectPreferredArchitecture(policy, available);
  if (selected === undefined)
    return absent(
      admitted ? "admitted_slice_mismatch" : "architecture_not_present",
    );
  const name = toolName(selected);
  if (admitted) return ok({ architecture: selected, toolName: name });
  const selector = architectureBaseName(name);
  return available.some(
    (candidate) =>
      candidate !== selected &&
      architectureBaseName(toolName(candidate)) === selector,
  )
    ? ambiguous(selector)
    : ok({ architecture: selected, toolName: name });
};
